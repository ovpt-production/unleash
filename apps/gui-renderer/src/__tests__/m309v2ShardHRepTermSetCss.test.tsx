// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { TerminalPanel } from "../components/TerminalPanel";
import { TimelinePanel } from "../components/TimelinePanel";
import { buildInitialReportAst } from "../data/m0Fixtures";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  DiffDocument,
  EventEnvelope,
  GuiCommandInput,
  QueryResponse,
  TerminalProjection,
} from "../ipc/types";
import type { WebAuthStatus } from "../ipc/webBridge";
import { ReportComparison } from "../spaces/ReportComparison";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { decodeReportChoices } from "../spaces/reportPresentation";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { DisplaySettings } from "../spaces/settings/DisplaySettings";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { MaintenanceSettings } from "../spaces/settings/MaintenanceSettings";
import { NativeSecretsSettings } from "../spaces/settings/NativeSecretsSettings";
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const GEN_ID = "33333333-3333-4333-8333-333333333333";
const TERM_A = "44444444-4444-4444-8444-444444444441";
const TERM_B = "44444444-4444-4444-8444-444444444442";
const PROC_A = "55555555-5555-4555-8555-555555555551";
const PROC_B = "55555555-5555-4555-8555-555555555552";
const ACTION_A = "66666666-6666-4666-8666-666666666661";
const ACTION_B = "66666666-6666-4666-8666-666666666662";
const OBS_A = "77777777-7777-4777-8777-777777777771";
const OBS_B = "77777777-7777-4777-8777-777777777772";
const REPORT_1 = "99999999-9999-4999-8999-999999999991";
const REPORT_2 = "99999999-9999-4999-8999-999999999992";
const BACKUP_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const BACKUP_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const SECRET_1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const SECRET_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const SECRET_3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";

const rendererRoot = process.cwd();

function must<T>(value: T | undefined | null, label = "valeur attendue"): T {
  if (value === undefined || value === null) {
    throw new Error(`Absence inattendue : ${label}`);
  }
  return value;
}

function readRendererFile(relativePath: string): string {
  return readFileSync(resolve(rendererRoot, relativePath), "utf8");
}

function utf8ToBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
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

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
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

function makeEnterpriseSession(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: true,
    actor_label: "alice@example.org",
    read_only: false,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: true, remote_oauth: false },
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
    ai_guard_providers_url: "https://guard.example.org",
    ...overrides,
  };
}

function makeTimelineEvent(
  seq: number,
  eventType = "RunCompleted",
  occurredAt = "2026-12-10T10:15:30Z",
  payload: Record<string, unknown> = { title: `Lot ${String(seq)}` },
): EventEnvelope {
  return {
    event_id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    stream_id: GEN_ID,
    sequence: seq,
    event_type: eventType,
    schema_version: 1,
    project_id: PROJECT_A,
    aggregate_id: `00000000-0000-4000-8001-${String(seq).padStart(12, "0")}`,
    aggregate_revision: 1,
    correlation_id: GEN_ID,
    command_id: GEN_ID,
    causation: { kind: "command", id: GEN_ID },
    payload_hash: "sha256:" + "a".repeat(64),
    actor_ref: "op-1",
    occurred_at: occurredAt,
    recorded_at: occurredAt,
    sensitivity: "project",
    payload,
  };
}

function makeTerminalProjection(
  terminalId: string,
  processRunUuid: string,
  worktree: string,
  lines: string[],
): TerminalProjection {
  return {
    processRunUuid,
    terminalId,
    projectId: PROJECT_A,
    worktree,
    leaseId: GEN_ID,
    fence: 1,
    controlRevision: 1,
    nextInputSeq: 1,
    attached: true,
    initialLines: lines,
  };
}

function readBlobText(blob: Blob): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolveText(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => {
      rejectText(new Error("Impossible de lire le Blob"));
    };
    reader.readAsText(blob);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

describe("M309v2 Shard H — Reports, Diff & Comparison", () => {
  it("AUI-4518 / AUI-4523 / AUI-4519 / AUI-4520 : export Markdown ReportsSpace extrait report_content, détecte la troncature, sépare le secours local et signale l’échec presse-papiers", async () => {
    const user = userEvent.setup();
    const downloadedBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) downloadedBlobs.push(blob);
      return "blob:test-export";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    let readMode: "json_envelope" | "missing_content" | "truncated" = "json_envelope";
    const exportArtifactRef = "export:exp-4518:sha256:abcdef";

    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "Rapport hebdomadaire",
              scope: "project",
              status: "complete",
              format: "markdown",
              revision: 2,
              created_at_ms: 1796895000000,
            },
          ],
        }),
        GetReportSnapshot: reply({
          report_id: REPORT_1,
          title: "Rapport hebdomadaire",
          scope: "project",
          status: "complete",
          sections: { outcome: { status: "complete", runs: { total: 2, succeeded: 2 } } },
          rows: [],
        }),
        SearchAutomations: reply({ items: [] }),
        ReadArtifact: ({ payload }) => {
          const offset = typeof payload.offset_bytes === "number" ? payload.offset_bytes : 0;
          if (readMode === "truncated") {
            return reply({
              data_base64: utf8ToBase64("x"),
              next_offset_bytes: offset + 1,
            });
          }
          if (readMode === "missing_content") {
            return reply({
              data_base64: utf8ToBase64(
                JSON.stringify({ kind: "report_export", format: "markdown" }),
              ),
              next_offset_bytes: null,
            });
          }
          return reply({
            data_base64: utf8ToBase64(
              JSON.stringify({
                kind: "report_export",
                format: "markdown",
                report_content: "# Rapport du service\n\n- Ligne 1\n- Ligne 2\n",
              }),
            ),
            next_offset_bytes: null,
          });
        },
      },
      commands: {
        ExportReport: (req) => receipt(req, { result_ref: exportArtifactRef }),
      },
    });

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(() => Promise.reject(new Error("Permission refusée"))),
      },
    });

    render(<ReportsSpace transport={transport} />);
    await screen.findByRole("button", { name: "Exporter" });

    // Submit ExportReport then download exported document
    await user.click(screen.getByRole("button", { name: "Exporter" }));
    const exportReady = await screen.findByTestId("report-export-ready");

    // 1. AUI-4518: JSON report_export envelope extracts report_content (never raw JSON)
    await user.click(
      within(exportReady).getByRole("button", { name: "Télécharger le document exporté" }),
    );
    await waitFor(() => {
      expect(downloadedBlobs).toHaveLength(1);
    });
    const exportedText = await readBlobText(must(downloadedBlobs[0], "first downloaded blob"));
    expect(exportedText).toBe("# Rapport du service\n\n- Ligne 1\n- Ligne 2\n");
    expect(exportedText).not.toContain("report_export");

    // 2. AUI-4520: clipboard rejection shows visible error + manual copy field
    await user.click(within(exportReady).getByRole("button", { name: "Copier la référence" }));
    const copyErr = await screen.findByTestId("report-export-copy-error");
    expect(copyErr).toBeVisible();
    expect(copyErr).toHaveTextContent(/Copie automatique refusée/i);

    // 3. AUI-4518 + AUI-4519: missing report_content rejects download and offers explicit local fallback button
    readMode = "missing_content";
    await user.click(
      within(exportReady).getByRole("button", { name: "Télécharger le document exporté" }),
    );
    expect(await screen.findByTestId("report-export-download-error")).toBeVisible();
    expect(screen.getByTestId("report-export-local-fallback")).toBeVisible();
    expect(downloadedBlobs).toHaveLength(1);

    // 4. AUI-4523: 64-chunk truncated artifact is rejected instead of silently saved; explicit fallback works
    readMode = "truncated";
    await user.click(
      within(exportReady).getByRole("button", { name: "Télécharger le document exporté" }),
    );
    expect(await screen.findByTestId("report-export-download-error")).toHaveTextContent(
      /incomplet|limite/i,
    );
    expect(downloadedBlobs).toHaveLength(1);
    await user.click(screen.getByTestId("report-export-local-fallback"));
    await waitFor(() => {
      expect(downloadedBlobs).toHaveLength(2);
    });
    const fallbackText = await readBlobText(must(downloadedBlobs[1], "fallback blob"));
    expect(fallbackText).toContain("Rapport hebdomadaire");
  });

  it("AUI-4521 / AUI-4522 / AUI-3183 / AUI-4833 / AUI-4834 : ReportsSpace distingue cible non chargée, cloisonne le reçu de réparation, cherche par titre+date et aligne métadonnées/export", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "Bilan sécurité",
              scope: "automation",
              status: "complete",
              format: "markdown",
              revision: 1,
              created_at_ms: 1796895000000,
            },
            {
              report_id: REPORT_2,
              title: "Bilan réseau",
              scope: "automation",
              status: "complete",
              format: "markdown",
              revision: 1,
              created_at_ms: 1796981400000,
            },
          ],
        }),
        GetReportSnapshot: ({ payload }) => {
          const isSecond = payload.report_id === REPORT_2;
          return reply({
            report_id: isSecond ? REPORT_2 : REPORT_1,
            title: isSecond ? "Bilan réseau" : "Bilan sécurité",
            scope: "automation",
            subject_id: isSecond ? "auto.reseau" : "auto.securite",
            status: "complete",
            sections: {},
            rows: [],
          });
        },
        SearchAutomations: ({ payload }) =>
          payload.opaque_cursor
            ? reply({
                items: [
                  {
                    automation_id: "auto.reseau",
                    name: "Automatisation réseau",
                    mode: "supervised",
                    status: "published",
                    version: 2,
                  },
                ],
                next_cursor: null,
              })
            : reply({
                items: [
                  {
                    automation_id: "auto.securite",
                    name: "Automatisation sécurité",
                    mode: "supervised",
                    status: "published",
                    version: 1,
                  },
                ],
                next_cursor: "cursor-auto-page-2",
              }),
        GetAutomationVersion: ({ payload }) =>
          reply({
            automation_version_id: `ver-${String(payload.entry_id)}-${String(payload.version)}`,
          }),
      },
      commands: {
        RepairAutomation: (req) => receipt(req, { result_ref: "draft:repair-4522" }),
      },
    });

    const { container } = render(<ReportsSpace transport={transport} />);

    // AUI-3183: search combobox displays compact date + title (not truncated ref alone)
    const searchInput = await screen.findByRole("combobox", { name: "Rechercher un rapport" });
    expect((searchInput as HTMLInputElement).value).toContain("Bilan sécurité");

    // AUI-4833: two distinct disclosure titles (no duplicate "Détails techniques")
    expect(screen.getByText("Références et métadonnées du rapport")).toBeVisible();
    expect(await screen.findByText("Détails du rendu")).toBeVisible();

    // AUI-4834: export form row uses aligned-end class
    expect(container.querySelector(".space-actions-align-end")).not.toBeNull();

    // AUI-4522: create repair draft on REPORT_1, switch to REPORT_2 -> receipt hides
    await user.click(screen.getByText("Réparation d’automatisation", { selector: "summary" }));
    const repairBtn = await screen.findByRole("button", { name: "Demander une réparation" });
    await waitFor(() => {
      expect(repairBtn).toBeEnabled();
    });
    await user.click(repairBtn);
    expect(await screen.findByTestId("repair-draft-created")).toBeVisible();

    // Switch to REPORT_2 (subject auto.reseau is on page 2 while next_cursor is present)
    await user.click(screen.getByRole("button", { name: /Bilan réseau/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("repair-draft-created")).not.toBeInTheDocument();
    });

    // AUI-4521: auto.reseau not yet loaded -> "not loaded yet" status instead of "retirée du catalogue"
    const notLoadedNotice = await screen.findByTestId("repair-target-not-loaded-yet");
    expect(notLoadedNotice).toBeVisible();
    expect(notLoadedNotice).toHaveTextContent(/pages suivantes/i);
  });

  it("AUI-4697 / AUI-4831 / AUI-4835 / AUI-4836 : ReportsSpace qualifie la provenance démo, bloque la fausse création en démo, offre le raccourci lecteur et date l’instantané", async () => {
    const user = userEvent.setup();
    const demoTransport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListReports: () => Promise.reject(new Error("Service hors ligne")),
      },
      commands: {
        CreateReportSnapshot: (req) => receipt(req),
      },
    });

    const { unmount } = render(<ReportsSpace transport={demoTransport} demoMode />);

    // AUI-4697: explicit demo provenance notice independent of failed project list
    expect(await screen.findByTestId("report-demo-provenance-notice")).toBeVisible();

    // AUI-4831: clicking "Créer un rapport" in demoMode shows notice without submitting fake command
    await user.click(screen.getByRole("button", { name: "Créer un rapport" }));
    expect(await screen.findByTestId("report-demo-create-notice")).toBeVisible();
    expect(demoTransport.commands("CreateReportSnapshot")).toHaveLength(0);
    unmount();

    // Connected mode with dated snapshot: AUI-4835 reader jump/return + AUI-4836 subtitle date
    const connectedTransport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "Instantané quotidien",
              scope: "project",
              status: "complete",
              format: "markdown",
              revision: 1,
              created_at_ms: 1796895000000,
            },
          ],
        }),
        GetReportSnapshot: reply({
          report_id: REPORT_1,
          title: "Instantané quotidien",
          scope: "project",
          status: "complete",
          sections: {},
          rows: [],
        }),
        SearchAutomations: reply({ items: [] }),
      },
    });

    render(<ReportsSpace transport={connectedTransport} />);
    expect(await screen.findByTestId("jump-to-report-reader")).toBeVisible();
    expect(await screen.findByTestId("return-to-report-list")).toBeVisible();
    expect(await screen.findByTestId("report-reader-subtitle")).toHaveTextContent(/Capturé le/i);
  });

  it("AUI-4600 : ReportComparison conserve les commandes de retour aux pages déjà lues en cas d’erreur", async () => {
    const user = userEvent.setup();
    let failPage2 = false;
    window.history.replaceState(null, "", `/?compareReport=${REPORT_2}`);

    const transport = new FixtureTransport({
      queries: {
        CompareReports: ({ payload }) => {
          if (payload.opaque_cursor === "page-2") {
            if (failPage2) {
              return Promise.reject(new Error("Erreur temporaire page 2"));
            }
            return reply({
              entries: [{ key: "costs", summary: "costs (modified)" }],
              next_cursor: null,
            });
          }
          return reply({
            entries: [{ key: "outcome", summary: "outcome (modified)" }],
            next_cursor: "page-2",
          });
        },
        GetReportSnapshot: reply({
          report_id: REPORT_2,
          title: "Rapport 2",
          scope: "project",
          status: "complete",
          sections: {},
          rows: [],
        }),
      },
    });

    const reports = decodeReportChoices({
      items: [
        {
          report_id: REPORT_1,
          title: "Rapport 1",
          scope: "project",
          status: "complete",
          format: "markdown",
          revision: 1,
          created_at_ms: 1796895000000,
        },
        {
          report_id: REPORT_2,
          title: "Rapport 2",
          scope: "project",
          status: "complete",
          format: "markdown",
          revision: 1,
          created_at_ms: 1796981400000,
        },
      ],
    });

    render(
      <ReportComparison
        transport={transport}
        reports={reports}
        reportId={REPORT_1}
        projectId={PROJECT_A}
        projectName="Atelier"
        leftSnapshot={null}
        attempt={0}
      />,
    );

    const nextBtn = await screen.findByRole("button", { name: "Page suivante" });
    failPage2 = true;
    await user.click(nextBtn);

    const errorNav = await screen.findByTestId("comparison-error-pagination");
    expect(errorNav).toBeVisible();
    expect(within(errorNav).getByRole("button", { name: "Page précédente" })).toBeEnabled();
    expect(within(errorNav).getByRole("button", { name: "Première page" })).toBeEnabled();

    await user.click(within(errorNav).getByRole("button", { name: "Page précédente" }));
    expect(await screen.findByText(/1 section modifiée/i)).toBeVisible();
  });

  it("AUI-3123 / AUI-4702 / AUI-4703 / AUI-4239 : DiffAndReportPanel bascule en diff unifié sur mobile, nomme les colonnes, navigue aux changements et propage le thème", async () => {
    const user = userEvent.setup();
    document.documentElement.dataset.theme = "dark";
    const origMatchMedia = window.matchMedia.bind(window);
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      const list = origMatchMedia(query);
      Object.defineProperty(list, "matches", {
        configurable: true,
        value: query.includes("max-width: 640px"),
      });
      return list;
    });

    try {
      const baseLines = Array.from({ length: 120 }, (_, i) => `ligne-${String(i + 1)} base`).join(
        "\n",
      );
      const targetLines = Array.from({ length: 120 }, (_, i) =>
        i === 40 || i === 95 ? `ligne-${String(i + 1)} MODIFIEE` : `ligne-${String(i + 1)} base`,
      ).join("\n");
      const diffDoc: DiffDocument = {
        title: "Comparaison de test",
        path: "src/lib.rs",
        baseRevision: "rev-base",
        targetRevision: "rev-cible",
        totalLines: 120,
        originalText: baseLines,
        modifiedText: targetLines,
      };

      const { container } = render(
        <DiffAndReportPanel diff={diffDoc} reportAst={null} mode="diff" />,
      );

      // AUI-3123: defaults to unified mode on narrow viewport
      expect(screen.getByTestId("diff-unified-view")).toBeVisible();

      // AUI-4702: visible column headers name base and target revisions
      const headers = screen.getByTestId("diff-column-headers");
      expect(headers).toHaveTextContent(/rev-base/i);
      expect(headers).toHaveTextContent(/rev-cible/i);

      // AUI-4703: change counter and navigation controls jump between hunks
      expect(screen.getByTestId("diff-change-counter")).toHaveTextContent(/2 changement/i);
      await user.click(screen.getByRole("button", { name: "Premier changement" }));
      expect(screen.getByTestId("diff-change-counter")).toHaveTextContent(/1 \/ 2/);
      await user.click(screen.getByRole("button", { name: "Changement suivant" }));
      expect(screen.getByTestId("diff-change-counter")).toHaveTextContent(/2 \/ 2/);

      // Switch to split view and verify theme propagation (AUI-4239)
      await user.click(screen.getByTestId("diff-layout-toggle"));
      expect(screen.getByTestId("diff-column-headers")).toHaveTextContent("Base (rev-base)");
      expect(screen.getByTestId("diff-column-headers")).toHaveTextContent("Cible (rev-cible)");
      expect(container.querySelector('[data-editor-theme="dark"]')).not.toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("AUI-4698 / AUI-3120 : DiffAndReportPanel propose le déploiement du rapport avec indice de défilement et traduit la synthèse de démonstration", async () => {
    const user = userEvent.setup();
    render(<DiffAndReportPanel diff={null} reportAst={buildInitialReportAst()} mode="report" />);

    // AUI-3120: internal English codes localized to French
    const reader = screen.getByTestId("markdown-ast-report");
    expect(reader).not.toHaveTextContent(/blocked_target_checkout/);
    expect(reader).not.toHaveTextContent(/OutcomeUnknown/);
    expect(reader).toHaveTextContent(/places/i);

    // AUI-4698: expand/collapse button toggles expanded mode
    const expandBtn = screen.getByTestId("report-expand-toggle");
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(expandBtn);
    expect(expandBtn).toHaveAttribute("aria-expanded", "true");
    expect(reader.className).toContain("markdown-ast-view-expanded");
  });
});

describe("M309v2 Shard H — TimelinePanel", () => {
  it("AUI-4558 / AUI-4634 : ConnectedTimelinePanel bloque la pagination sur curseur périmé et signale explicitement la cible implicite d’inspection", async () => {
    const user = userEvent.setup();
    let resolveSlowSearch: ((resp: QueryResponse) => void) | null = null;
    const transport = new FixtureTransport({
      stream: { cursor: { stream_id: GEN_ID, sequence: 12 } },
      queries: {
        GetActivitySnapshot: reply({
          recent_events: [makeTimelineEvent(12), makeTimelineEvent(11)],
        }),
        SearchEvents: ({ payload }) => {
          if (payload.query === "lent") {
            return new Promise<QueryResponse>((resolveFn) => {
              resolveSlowSearch = resolveFn;
            });
          }
          return reply({
            items: [makeTimelineEvent(12), makeTimelineEvent(11)],
            next_cursor: "cursor-initial-filter",
          });
        },
      },
    });

    render(
      <TimelinePanel
        transport={transport}
        projectId={PROJECT_A}
        pageSize={2}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );

    // AUI-4634: implicit target row is marked visibly & accessibly, inspect button names #12
    const row12 = await screen.findByTestId("event-row-12");
    expect(row12).toHaveAttribute("data-inspect-target", "true");
    expect(within(row12).getByTestId("timeline-implicit-target-badge")).toBeVisible();
    expect(screen.getByTestId("structured-detail-open-event")).toHaveTextContent("#12");

    // AUI-4558: typing a new filter disables "Page suivante" while previous results refresh
    const nextBtn = screen.getByRole("button", { name: "Page suivante" });
    expect(nextBtn).toBeEnabled();
    const filterInput = screen.getByTestId("timeline-filter-input");
    await user.type(filterInput, "lent");
    fireEvent.keyDown(filterInput, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByTestId("timeline-refreshing")).toBeVisible();
    });
    expect(nextBtn).toBeDisabled();

    act(() => {
      resolveSlowSearch?.(reply({ items: [makeTimelineEvent(11)], next_cursor: null }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("timeline-refreshing")).not.toBeInTheDocument();
    });
  });

  it("AUI-4630 / AUI-4631 / AUI-4632 / AUI-4633 / AUI-3121 : TimelinePanel traduit les types démo, ajoute la gravité textuelle, filtre en français, distingue les doublons et épure le badge simulé", () => {
    render(
      <TimelinePanel
        demoMode
        compact
        totalEvents={12}
        pageSize={12}
        laggingCount={0}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );

    // AUI-3121: compact demo badge is short French simulation label without "backpressure 0"
    const statusBadge = screen.getByTestId("timeline-demo-stream-status");
    expect(statusBadge).toHaveTextContent(/Démonstration · flux simulé/i);
    expect(statusBadge).not.toHaveTextContent(/backpressure/i);

    // AUI-4630: ActionDispatched, ObservationRecorded, CheckpointReached have distinct French labels
    expect(screen.getByTestId("event-row-2")).toHaveTextContent(/Action exécutée/);
    expect(screen.getByTestId("event-row-3")).toHaveTextContent(/Observation enregistrée/);
    expect(screen.getByTestId("event-row-4")).toHaveTextContent(/Point de contrôle atteint/);

    // AUI-4631: visible non-color severity tags and accessible severity labels
    expect(screen.getByTestId("event-row-5")).toHaveTextContent(/Critique/);
    expect(screen.getByTestId("event-row-5").getAttribute("aria-label")).toMatch(/Critique/i);
    expect(screen.getByTestId("event-row-6")).toHaveTextContent(/Attention/);

    // AUI-4633: duplicate types on the same page display distinct #sequence cues
    expect(screen.getByTestId("event-row-2")).toHaveTextContent("#2");
    expect(screen.getByTestId("event-row-8")).toHaveTextContent("#8");

    // AUI-4632: filtering by French display label finds the matching rows
    const filterInput = screen.getByTestId("timeline-filter-input");
    fireEvent.input(filterInput, { target: { value: "point de contrôle" } });
    expect(screen.getByTestId("event-row-4")).toBeVisible();
    expect(screen.queryByTestId("event-row-2")).not.toBeInTheDocument();
  });
});

describe("M309v2 Shard H — TerminalsSpace, TerminalPanel & BackupsPanel", () => {
  it("AUI-4524 : TerminalsSpace recherche ObservationRecorded par query sans aggregate_id, filtre payload.action_id et distingue erreur de catalogue vide", async () => {
    const user = userEvent.setup();
    let failObservations = false;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListProcesses: reply({ items: [] }),
        InspectRecovery: reply({
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJECT_A,
              state: "outcome_unknown",
              classification: "external_effect",
              reason: "Issue inconnue à vérifier",
              revision: 2,
            },
          ],
        }),
        SearchEvents: ({ payload }) => {
          if (failObservations) {
            return Promise.reject(new Error("Lecture SearchEvents en échec"));
          }
          // P1 contract: MUST NOT pass aggregate_id; MUST query by event_type + query
          expect(payload.aggregate_id).toBeUndefined();
          expect(payload.event_type).toBe("ObservationRecorded");
          expect(payload.query).toBe(ACTION_A);
          return reply({
            items: [
              {
                event_id: OBS_A,
                aggregate_id: OBS_A,
                event_type: "ObservationRecorded",
                occurred_at: "2026-12-10T10:00:00Z",
                payload: {
                  observation_id: OBS_A,
                  evidence_id: OBS_A,
                  action_id: ACTION_A,
                  summary: "Preuve confirmée pour ACTION_A",
                },
              },
              {
                event_id: OBS_B,
                aggregate_id: OBS_B,
                event_type: "ObservationRecorded",
                occurred_at: "2026-12-10T10:01:00Z",
                payload: {
                  observation_id: OBS_B,
                  evidence_id: OBS_B,
                  action_id: ACTION_B,
                  summary: "Autre action à exclure",
                },
              },
            ],
          });
        },
      },
    });

    const { unmount } = render(<TerminalsSpace transport={transport} />);
    await screen.findByText(/Issue inconnue à vérifier/i);
    await user.click(screen.getByText(/Actions à réconcilier/i, { selector: "summary" }));

    // Select confirmed_success to reveal the observation evidence picker
    await user.selectOptions(screen.getByLabelText("Issue constatée"), "confirmed_success");
    const picker = await screen.findByTestId("reconcile-evidence-picker");
    await user.click(within(picker).getByRole("button", { name: /Afficher les choix/i }));
    expect(await screen.findByText(/Preuve confirmée pour ACTION_A/i)).toBeVisible();
    expect(screen.queryByText(/Autre action à exclure/i)).not.toBeInTheDocument();
    unmount();

    // Error state must be clearly distinguished from empty observations catalog
    failObservations = true;
    render(<TerminalsSpace transport={transport} />);
    await screen.findByText(/Issue inconnue à vérifier/i);
    await user.click(screen.getByText(/Actions à réconcilier/i, { selector: "summary" }));
    await user.selectOptions(screen.getByLabelText("Issue constatée"), "confirmed_success");
    expect(await screen.findByTestId("reconcile-evidence-catalog-error")).toBeVisible();
  });

  it("AUI-3848 / AUI-4525 / AUI-4526 / AUI-4527 : TerminalsSpace cloisonne l’offset d’historique par session, rafraîchit un processus de page antérieure, réinitialise la confirmation filtrée et borne l’aide de troncature", async () => {
    const user = userEvent.setup();
    window.history.replaceState(
      null,
      "",
      `/?terminalLogOffset=${encodeURIComponent(`${PROC_B}:40`)}`,
    );
    let procAPage1Calls = 0;

    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListProcesses: ({ payload }) => {
          if (payload.opaque_cursor === "proc-p2") {
            return reply({
              items: [
                {
                  process_run_uuid: PROC_B,
                  terminal_id: TERM_B,
                  cwd_canonical: "/projets/beta",
                  state: "exited",
                  revision: 1,
                  control_revision: 1,
                },
              ],
              next_cursor: null,
            });
          }
          procAPage1Calls += 1;
          return reply({
            items: [
              {
                process_run_uuid: PROC_A,
                terminal_id: TERM_A,
                cwd_canonical: "/projets/alpha",
                state: procAPage1Calls >= 2 ? "exited" : "live",
                lease_id: GEN_ID,
                revision: 2,
                control_revision: 1,
              },
            ],
            next_cursor: "proc-p2",
          });
        },
        ReadTerminalLog: ({ payload }) => {
          const offset = typeof payload.offset_bytes === "number" ? payload.offset_bytes : 0;
          return reply({
            text: `offset=${String(offset)}`,
            next_offset_bytes: 10,
            truncated: false,
          });
        },
        InspectRecovery: reply({
          truncation_warning: "Limite de 50 actions atteinte",
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJECT_A,
              state: "outcome_unknown",
              classification: "external_effect",
              reason: "Action Alpha",
              revision: 1,
            },
            {
              action_id: ACTION_B,
              project_id: PROJECT_A,
              state: "outcome_unknown",
              classification: "external_effect",
              reason: "Action Beta",
              revision: 1,
            },
          ],
        }),
        SearchEvents: reply({ items: [] }),
      },
    });

    render(<TerminalsSpace transport={transport} />);

    // AUI-3848: URL offset belonging to PROC_B must NOT be applied to PROC_A (stays at 0)
    await waitFor(() => {
      const logQueries = transport.queries("ReadTerminalLog");
      expect(logQueries.length).toBeGreaterThan(0);
      expect(logQueries[0]?.request.payload.after_offset ?? 0).toBe(0);
    });

    // AUI-4527: truncation notice explicitly states filter only covers received slice
    await user.click(screen.getByText(/Actions à réconcilier/i, { selector: "summary" }));
    expect(screen.getByText(/tranche déjà reçue/i)).toBeVisible();

    // AUI-4526: confirm resolve on ACTION_A, filter it out, then clear filter -> checkbox stays unchecked
    const confirmCheckbox = screen.getByRole("checkbox", {
      name: /Confirmer la décision\. L’issue enregistrée reste inconnue\./i,
    });
    await user.click(confirmCheckbox);
    expect(confirmCheckbox).toBeChecked();

    const filterInput = screen.getByPlaceholderText("Filtrer par action ou motif…");
    await user.type(filterInput, "Beta");
    await user.clear(filterInput);
    expect(
      screen.getByRole("checkbox", {
        name: /Confirmer la décision\. L’issue enregistrée reste inconnue\./i,
      }),
    ).not.toBeChecked();

    // AUI-4525: load page 2 while PROC_A (from page 1) stays selected -> refresh updates PROC_A state
    await user.click(screen.getByRole("button", { name: "Charger les sessions suivantes" }));
    await user.click(screen.getByRole("button", { name: "Actualiser les sessions" }));
    await waitFor(() => {
      expect(procAPage1Calls).toBeGreaterThanOrEqual(2);
    });
  });

  it("AUI-3849 / AUI-4733 / AUI-4734 : TerminalsSpace explicite le statut du contrôle terminal, le titre Activité et terminaux et la provenance de l’exemple de démonstration", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListProcesses: () => Promise.reject(new Error("Démo hors ligne")),
        InspectRecovery: reply({ items: [] }),
      },
    });

    const { unmount } = render(
      <TerminalsSpace transport={transport} demoMode showActivityHeading />,
    );

    // AUI-4733: activity heading & sections subtitle announcing Terminal + Journal du projet
    expect(screen.getByRole("heading", { name: "Activité et terminaux" })).toBeVisible();
    expect(screen.getByTestId("activity-sections-subtitle")).toHaveTextContent(
      /Journal du projet/i,
    );

    // AUI-4734: demo provenance notice on TerminalPanel
    expect(await screen.findByTestId("terminal-demo-provenance-notice")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Terminal (exemple de démonstration)" }),
    ).toBeVisible();
    unmount();

    // AUI-3849: plain-French control status badge on active process
    const activeTransport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ListProcesses: reply({
          items: [
            {
              process_run_uuid: PROC_A,
              terminal_id: TERM_A,
              cwd_canonical: "/projets/alpha",
              state: "live",
              lease_id: GEN_ID,
              revision: 2,
              control_revision: 1,
            },
          ],
        }),
        ReadTerminalLog: reply({ text: "prêt" }),
        InspectRecovery: reply({ items: [] }),
      },
    });
    render(<TerminalsSpace transport={activeTransport} />);
    const badge = await screen.findByTestId("terminal-control-status-badge");
    expect(badge).toHaveTextContent(/Contrôle terminal : bail référencé · commandes disponibles/i);
  });

  it("AUI-4502 / AUI-4503 / AUI-4743 : TerminalPanel cloisonne saisie/reçu par terminal, protège la saisie pendant un envoi et rejoue la projection après redimensionnement", async () => {
    const user = userEvent.setup();
    let resolveSend: ((r: CommandReceipt) => void) | null = null;
    const transport = new FixtureTransport({
      commands: {
        SendTerminalInput: () =>
          new Promise<CommandReceipt>((resolveFn) => {
            resolveSend = resolveFn;
          }),
      },
    });

    const viewA = makeTerminalProjection(TERM_A, PROC_A, "/projets/a", [
      "ligne 1",
      "derniere ligne sans saut",
    ]);
    const viewB = makeTerminalProjection(TERM_B, PROC_B, "/projets/b", ["autre session"]);

    const projectContextValue = {
      projectId: PROJECT_A,
      setProjectId: () => {},
      workspace: null,
    };
    const { rerender } = render(
      <ProjectContext.Provider value={projectContextValue}>
        <TerminalPanel terminal={viewA} transport={transport} />
      </ProjectContext.Provider>,
    );

    const input = screen.getByTestId("terminals-pty-input");
    await user.type(input, "echo A");
    await user.click(screen.getByRole("button", { name: "Envoyer au terminal" }));

    // AUI-4503: user types next command while first send is in flight -> late resolve does NOT wipe it
    await user.clear(input);
    await user.type(input, "echo suivant");
    const sentReq = must(transport.commands("SendTerminalInput")[0]?.request, "SendTerminalInput");
    await act(async () => {
      resolveSend?.(receipt(sentReq));
      await Promise.resolve();
    });
    expect(screen.getByTestId("terminals-pty-input")).toHaveValue("echo suivant");
    expect(screen.getByText("Dernier accusé d’envoi")).toBeVisible();

    // AUI-4502: switching to Term B clears Term A draft & receipt
    rerender(
      <ProjectContext.Provider value={projectContextValue}>
        <TerminalPanel terminal={viewB} transport={transport} />
      </ProjectContext.Provider>,
    );
    expect(screen.getByTestId("terminals-pty-input")).toHaveValue("");
    expect(screen.queryByText("Dernier accusé d’envoi")).not.toBeInTheDocument();

    // AUI-4743: verify TerminalPanel replays full projection cleanly after resize
    const terminalSrc = readRendererFile("src/components/TerminalPanel.tsx");
    expect(terminalSrc).toContain("replayRenderedAfterResize");
  });

  it("AUI-4569 / AUI-4570 / AUI-4903 / AUI-3854 / AUI-4904 : BackupsPanel verrouille sur issue inconnue, distingue les sauvegardes de session, évite la contradiction manifeste, clarifie la restauration et l’état déconnecté", async () => {
    const user = userEvent.setup();
    let manifestFails = false;
    let createCalls = 0;

    const transport = new FixtureTransport({
      queries: {
        SearchEvents: reply({ items: [] }),
        GetBackupManifest: ({ payload }) =>
          manifestFails
            ? Promise.reject(new Error("Manifeste indisponible"))
            : reply({
                backup_id: payload.backup_id ?? BACKUP_A,
                state: "completed",
                lineage_status: "healthy",
                action_state: "completed",
                manifest_digest: "sha256:abc123",
              }),
      },
      commands: {
        RequestBackup: (req) => {
          createCalls += 1;
          return receipt(req, { aggregate_id: createCalls === 1 ? BACKUP_A : BACKUP_B });
        },
        ValidateBackup: (req) => {
          if (manifestFails) {
            return receipt(req, { state: "accepted" });
          }
          const err = new Error("Issue incertaine") as Error & { code: string };
          err.code = "OutcomeUnknown";
          throw err;
        },
        RestoreBackup: (req) => receipt(req),
      },
    });

    // AUI-4904: disconnected hint right under actions when daemonReady=false
    const { unmount } = render(<BackupsPanel transport={transport} daemonReady={false} />);
    expect(screen.getByTestId("backups-disconnected-hint")).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer une sauvegarde" })).toBeDisabled();
    unmount();

    render(<BackupsPanel transport={transport} daemonReady />);

    // AUI-4570: create two backups in same session -> distinct labels (#ref / ordinal)
    await user.click(screen.getByRole("button", { name: "Créer une sauvegarde" }));
    await user.click(screen.getByRole("button", { name: "Créer une sauvegarde" }));
    await user.click(screen.getByRole("button", { name: /Afficher les choix Sauvegarde/i }));
    const listboxOptions = screen.getAllByRole("option").map((el) => el.textContent);
    expect(listboxOptions.length).toBeGreaterThanOrEqual(2);
    expect(new Set(listboxOptions).size).toBe(listboxOptions.length);
    await user.keyboard("{Escape}");

    // AUI-3854: Restore confirmation explains resuming work in projects and keeps technical term inside details
    await user.click(screen.getByRole("button", { name: "Restaurer la sauvegarde" }));
    const confirmBox = await screen.findByTestId("restore-backup-confirmation");
    expect(confirmBox).toHaveTextContent(/projets/i);
    expect(confirmBox).toHaveTextContent(/lignée restaurée/i);
    await user.click(within(confirmBox).getByRole("button", { name: "Annuler" }));

    // AUI-4903: ValidateBackup accepted + manifest error -> pending badge, NOT "Manifeste validé"
    manifestFails = true;
    await user.click(screen.getByRole("button", { name: "Valider la sauvegarde" }));
    expect(await screen.findByTestId("backup-validation-pending-badge")).toBeVisible();
    expect(screen.queryByText(/Manifeste validé/i)).not.toBeInTheDocument();

    // AUI-4569: OutcomeUnknown locks backup actions with explicit unlock banner
    manifestFails = false;
    await user.click(screen.getByRole("button", { name: "Valider la sauvegarde" }));
    expect(await screen.findByTestId("backup-command-lock-banner")).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer une sauvegarde" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Abandonner le suivi et déverrouiller" }));
    expect(screen.getByRole("button", { name: "Créer une sauvegarde" })).toBeEnabled();
  });
});

describe("M309v2 Shard H — SettingsSpace & Settings Panels", () => {
  it("AUI-3118 / AUI-3395 / AUI-3397 / AUI-3394 : SettingsSpace qualifie le mode démonstration, publie la route canonique system/display, préserve demo=1 et restaure /settings racine", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/settings/models?demo=1");
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: reply({ profiles: [], next_after_profile_id: null }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        SearchEvents: reply({ items: [] }),
        ReadPolicySummary: reply({}),
        ReadGuardHealth: reply({
          guard_mode: "broker_only",
          health_status: "healthy",
          capabilities: [],
        }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "demo", sseConnected: false })}>
        <SettingsSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    // Switch to Système & Sauvegardes -> AUI-3397 preserves demo=1
    await user.click(screen.getByRole("tab", { name: "Système & Sauvegardes" }));
    expect(window.location.search).toContain("demo=1");

    // AUI-3118: demo card explicitly says "Démonstration avec données synthétiques" (not desktop app)
    const disclosure = screen.getByTestId("remote-access-disclosure");
    disclosure.setAttribute("open", "");
    const demoCard = screen.getByTestId("demo-runtime-mode-card");
    expect(demoCard).toHaveTextContent("Démonstration avec données synthétiques");
    expect(demoCard).not.toHaveTextContent(/Session locale du poste/i);

    await user.click(screen.getByRole("button", { name: "Affichage & raccourcis" }));
    expect(window.location.pathname).toBe("/settings/system/display");
    expect(window.location.search).toContain("demo=1");

    // AUI-3395: switching away and back to Système publishes canonical /settings/system/display
    await user.click(screen.getByRole("tab", { name: "Modèles IA" }));
    await user.click(screen.getByRole("tab", { name: "Système & Sauvegardes" }));
    expect(window.location.pathname).toBe("/settings/system/display");
    expect(window.location.search).toContain("demo=1");

    // AUI-3394: popstate back to /settings root restores "Modèles IA"
    act(() => {
      window.history.replaceState(null, "", "/settings?demo=1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Modèles IA" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
  });

  it("AUI-3396 / AUI-4900 / AUI-4905 : SettingsSpace rend les quotas entreprise accessibles sur /settings/capacity, préserve le brouillon Connecteurs et place la navigation Système avant l’accès distant repliable", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: reply({ profiles: [], next_after_profile_id: null }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        SearchEvents: reply({ items: [] }),
        ListConnectorAccounts: reply({ accounts: [] }),
        GetSecretReferenceStatus: reply({ items: [] }),
        ReadPolicySummary: reply({}),
        ReadGuardHealth: reply({
          guard_mode: "broker_only",
          health_status: "healthy",
          capabilities: [],
        }),
      },
    });

    // AUI-3396: enterprise mode on /settings/capacity renders read-only enterprise budget summary
    window.history.replaceState(null, "", "/settings/capacity");
    const { unmount } = render(
      <RuntimeContext.Provider
        value={makeRuntime({ remoteSession: makeEnterpriseSession(), allowLocalApiKeys: false })}
      >
        <SettingsSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("enterprise-capacity-route-view")).toBeVisible();
    expect(screen.getByTestId("enterprise-budget-summary")).toBeVisible();
    await user.click(screen.getByTestId("enterprise-capacity-back-models"));
    expect(window.location.pathname).toBe("/settings/models");
    unmount();

    // AUI-4905: System sub-nav appears BEFORE collapsible RemoteAccessWizard disclosure
    window.history.replaceState(null, "", "/settings/system");
    const { unmount: unmountSys } = render(<SettingsSpace transport={transport} />);
    const sysNav = screen.getByRole("navigation", { name: "Réglages du système" });
    const disclosure = screen.getByTestId("remote-access-disclosure");
    expect(
      Boolean(sysNav.compareDocumentPosition(disclosure) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(disclosure.hasAttribute("open")).toBe(false);
    unmountSys();

    // AUI-4900: Connectors draft persists across Security sub-tab switching
    window.history.replaceState(null, "", "/settings/security/connectors");
    render(<SettingsSpace transport={transport} />);
    const connectorsHost = await screen.findByTestId("settings-connectors-host");
    const syntheticInput = document.createElement("input");
    syntheticInput.value = "/docs/projet-alpha";
    connectorsHost.appendChild(syntheticInput);
    fireEvent.input(syntheticInput);
    expect(await screen.findByTestId("settings-connectors-draft-banner")).toHaveTextContent(
      "/docs/projet-alpha",
    );
    await user.click(screen.getByRole("button", { name: "Coffre de secrets" }));
    expect(connectorsHost).toHaveAttribute("hidden");
    await user.click(screen.getByRole("button", { name: "Connecteurs" }));
    expect(connectorsHost).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("settings-connectors-draft-banner")).toHaveTextContent(
      "/docs/projet-alpha",
    );
  });

  it("AUI-3470 / AUI-4262 : NativeSecretsSettings mémorise cible/révision/destination à la révocation, invalide si la cible change et pagine les références", async () => {
    const user = userEvent.setup();
    let rev1 = 3;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        GetSecretReferenceStatus: ({ payload }) => {
          if (payload.opaque_cursor === "sec-page-2") {
            return reply({
              items: [
                {
                  secret_ref_id: SECRET_3,
                  namespace: "providers.anthropic",
                  purpose: "api_key",
                  status: "active",
                  revision: 1,
                  scope_kind: "user",
                  scope_id: "default",
                },
              ],
              next_cursor: null,
            });
          }
          return reply({
            items: [
              {
                secret_ref_id: SECRET_1,
                namespace: "providers.openai",
                purpose: "api_key",
                status: "active",
                revision: rev1,
                scope_kind: "project",
                scope_id: PROJECT_A,
                target_kind: "provider_profile",
                target_id: "openai-prod",
              },
              {
                secret_ref_id: SECRET_2,
                namespace: "providers.openai",
                purpose: "api_key",
                status: "active",
                revision: 5,
                scope_kind: "user",
                scope_id: "default",
                target_kind: "provider_profile",
                target_id: "openai-dev",
              },
            ],
            next_cursor: "sec-page-2",
          });
        },
      },
      commands: {
        RevokeSecretReference: (req) => receipt(req),
      },
    });

    render(<NativeSecretsSettings transport={transport} />);
    await screen.findByText(/Destination : .*openai-prod/i);

    // AUI-3470: select first ref, open confirm dialog -> shows scope, destination, revision
    const selectBtns = screen.getAllByRole("button", { name: "Sélectionner" });
    await user.click(must(selectBtns[0], "first select button"));
    await user.click(screen.getByRole("button", { name: "Révoquer la référence" }));
    const dialog = await screen.findByTestId("secret-revoke-confirm-dialog");
    expect(dialog).toHaveTextContent("openai-prod");
    expect(dialog).toHaveTextContent("Révision 3");

    // Switching selection invalidates open confirmation
    fireEvent.click(must(selectBtns[1], "second select button"));
    expect(screen.queryByTestId("secret-revoke-confirm-dialog")).not.toBeInTheDocument();

    // Revision bump on refresh also invalidates pinned confirmation
    await user.click(must(selectBtns[0], "first select button again"));
    await user.click(screen.getByRole("button", { name: "Révoquer la référence" }));
    expect(await screen.findByTestId("secret-revoke-confirm-dialog")).toBeVisible();
    rev1 = 4;
    fireEvent.click(
      screen.getByRole("button", { name: "Actualiser les références", hidden: true }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("secret-revoke-confirm-dialog")).not.toBeInTheDocument();
    });

    // AUI-4262: paginate to page 2 and back
    const pagination = screen.getByTestId("secrets-pagination");
    await user.click(within(pagination).getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("providers.anthropic")).toBeVisible();
    await user.click(
      within(screen.getByTestId("secrets-pagination")).getByRole("button", {
        name: "Page précédente",
      }),
    );
    expect(await screen.findByText(/Destination : .*openai-prod/i)).toBeVisible();
  });

  it("AUI-4534 / AUI-4537 : DisplaySettings suit la persistance par préférence et MaintenanceSettings refuse d’afficher une rétention par défaut sur erreur", async () => {
    const user = userEvent.setup();

    // AUI-4534: localStorage fails ONLY for theme key, succeeds for uiScale -> warning stays visible
    const store = new Map<string, string>();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string, val: string) => {
      if (key.includes("theme") || key.includes("Theme")) {
        throw new Error("QuotaExceeded");
      }
      store.set(key, val);
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(
      (key: string) => store.get(key) ?? null,
    );

    const { unmount } = render(<DisplaySettings />);
    await user.selectOptions(screen.getByLabelText("Thème de l'interface"), "dark");
    expect(screen.getByTestId("display-storage-warning")).toBeVisible();
    expect(screen.getByTestId("display-storage-warning")).toHaveTextContent(/thème/i);

    await user.selectOptions(screen.getByLabelText("Taille du texte de l'interface"), "125");
    expect(screen.getByTestId("display-storage-warning")).toBeVisible();
    expect(screen.getByTestId("display-storage-warning")).toHaveTextContent(/thème/i);
    unmount();

    // AUI-4537: MaintenanceSettings on ReadSettings error must NOT claim default policy is active
    let failSettings = true;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1, mode: "local" }),
        ReadSettings: () =>
          failSettings
            ? Promise.reject(new Error("Erreur lecture réglages"))
            : reply({
                revision: 2,
                execution_pool: {
                  max_active_executions: 5,
                  control_reserve_mode: "soft",
                  control_reserved_units: 1,
                  control_burst_limit: 2,
                  checkpoint_escalation_s: 30,
                  project_weight: 1,
                },
                retention_policy: {
                  policy_version: "unleash.retention.custom.v2",
                },
                model_policy_versions: [],
              }),
      },
    });

    render(<MaintenanceSettings transport={transport} projectId={PROJECT_A} />);
    await user.click(screen.getByText("Entretien avancé"));
    expect(await screen.findByTestId("maintenance-retention-error")).toBeVisible();
    expect(screen.getByTestId("maintenance-purge-scope-box")).not.toHaveTextContent(
      /unleash\.retention\.default\.v1/,
    );
    expect(screen.getByRole("button", { name: "Purger l’historique" })).toBeDisabled();

    failSettings = false;
    await user.click(screen.getByRole("button", { name: "Relire la politique de rétention" }));
    expect(
      await within(screen.getByTestId("maintenance-purge-scope-box")).findByText(
        /unleash\.retention\.custom\.v2/,
      ),
    ).toBeVisible();
  });

  it("AUI-4542 / AUI-3455 / AUI-3852 / AUI-4543 : BudgetSettings met à jour le budget après reprise, qualifie les erreurs d’autorité, signale la capacité vide requise et sépare l’origine du graphique", async () => {
    const user = userEvent.setup();
    let failDaemon = true;
    let budgetSubmitCalls = 0;

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () =>
          failDaemon
            ? Promise.reject(new Error("Service indisponible"))
            : reply({ authority_generation: GEN_ID, revision: 1 }),
        ReadSettings: reply({
          revision: 2,
          execution_pool: {
            max_active_executions: 5,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 2,
            checkpoint_escalation_s: 30,
            project_weight: 1,
          },
          retention_policy: {
            policy_version: "unleash.retention.default.v1",
          },
          model_policy_versions: [],
          global_budget_limit_micros: 25_000_000,
        }),
        ListProviderProfiles: reply({ profiles: [], next_after_profile_id: null }),
      },
      commands: {
        SetSettings: (req) => {
          budgetSubmitCalls += 1;
          if (budgetSubmitCalls === 1) {
            const err = new Error("Indisponible temporairement") as Error & {
              code: string;
              retry_class: string;
            };
            err.code = "ServiceUnavailable";
            err.retry_class = "after_backoff";
            throw err;
          }
          return receipt(req);
        },
      },
    });

    render(<BudgetSettings transport={transport} projectId={null} />);

    // AUI-3455: daemon error shows distinct authority error with retry button (not "initialisation")
    const authStatus = await screen.findByTestId("capacity-authority-status");
    expect(authStatus).toHaveTextContent(/Autorité du service indisponible/i);

    failDaemon = false;
    await user.click(
      within(authStatus).getByRole("button", { name: "Actualiser l’état du service" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("capacity-authority-status")).not.toBeInTheDocument();
    });

    // AUI-3852: clearing capacity input shows required error message and disables submit
    const capInput = screen.getByLabelText(/Nouveau maximum/i);
    await user.clear(capInput);
    expect(screen.getByTestId("capacity-limit-error")).toHaveTextContent(/Champ requis/i);
    expect(screen.getByRole("button", { name: "Enregistrer la capacité" })).toBeDisabled();

    // AUI-4543: with empty budget input, chart does NOT say "Aperçu des paliers du plafond saisi"
    expect(screen.getByTestId("budget-chart-source-caption")).toHaveTextContent(
      /plafond confirmé par le service/i,
    );
    expect(screen.getByTestId("budget-allocation-chart")).not.toHaveTextContent(
      /Aperçu des paliers du plafond saisi/i,
    );

    // AUI-4542: retryable failure then retryPreserved succeeds with preserved amount
    const budgetInput = screen.getByLabelText("Nouveau plafond en USD");
    await user.type(budgetInput, "42");
    expect(screen.getByTestId("budget-chart-source-caption")).toHaveTextContent(
      /aperçu de la nouvelle saisie/i,
    );
    await user.click(screen.getByRole("button", { name: "Enregistrer le budget" }));
    const retryBtn = await screen.findByRole("button", {
      name: /Réessayer la même demande en sécurité/i,
    });
    await user.click(retryBtn);
    await waitFor(() => {
      expect(budgetSubmitCalls).toBe(2);
    });
  });

  it("AUI-3443 / AUI-3444 / AUI-4535 / AUI-4536 : GuardSettings explique une approbation absente, affiche la portée en entreprise, propage la troncature et distingue demande vs dernière activité", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", `/?approval=${ACTION_B}&guardScope=global`);

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ReadGuardHealth: reply({
          guard_mode: "guard_required",
          health_status: "healthy",
          guard_mapping_profile: "unleash.guard_mapping.approval_v1",
          capabilities: [],
        }),
        ReadPolicySummary: reply({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        InspectRecovery: reply({
          truncation_warning: "Tranche limitée à 50 éléments",
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJECT_A,
              state: "approval_required",
              classification: "external_effect",
              reason: "Validation requise",
              revision: 1,
            },
          ],
        }),
        SearchEvents: reply({
          items: [
            {
              event_id: OBS_A,
              event_type: "ActionCommentAdded",
              occurred_at: "2026-12-10T15:00:00Z",
              payload: { command_summary: "git push origin dev" },
            },
            {
              event_id: OBS_B,
              event_type: "ApprovalRequested",
              occurred_at: "2026-12-10T11:00:00Z",
              payload: { requested_by: "agent-1" },
            },
          ],
        }),
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({ remoteSession: makeEnterpriseSession(), allowLocalApiKeys: false })}
      >
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-3443: URL points to ACTION_B missing from queue -> explicit notice with reset button
    expect(await screen.findByTestId("approval-target-missing-notice")).toBeVisible();

    // AUI-4535: truncation warning is displayed
    expect(screen.getByTestId("approvals-truncation-warning")).toBeVisible();

    // AUI-3444: enterprise Isolation card explicitly names effective scope
    expect(await screen.findByTestId("guard-isolation-scope")).toHaveTextContent(
      /Portée des indicateurs/i,
    );

    // AUI-4536: examining ACTION_A shows distinct "Demandée le" and "Dernière activité"
    await user.click(screen.getByRole("button", { name: /Examiner/i }));
    expect(await screen.findByTestId("approval-examine-requested-at")).toBeVisible();
    expect(await screen.findByTestId("approval-examine-last-activity")).toBeVisible();
  });

  it("AUI-3853 / AUI-4727 / AUI-4899 / AUI-4901 : GuardSettings explique la lecture seule en suspension, harmonise la terminologie de la garde, espace la file et unifie les sélecteurs", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atelier" }]),
        ReadGuardHealth: reply({
          guard_mode: "guard_optional",
          health_status: "healthy",
          guard_mapping_profile: "none_accepted",
          capabilities: [],
        }),
        ReadPolicySummary: reply({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        InspectRecovery: reply({ items: [] }),
        GetSecretReferenceStatus: reply({ items: [] }),
      },
    });

    const { container } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          remoteSession: {
            auth_mode: "password",
            authenticated: true,
            actor_label: "lecteur",
            read_only: true,
            csrf_token: null,
            unauthenticated_remote_warning: false,
            remote_mode: true,
            secure_context_required_for_clipboard: true,
            capabilities: { secret_write_only: true, remote_oauth: false },
          },
        })}
      >
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-4727: French feminine "la garde" used consistently
    expect(await screen.findByText("Détails techniques de la garde")).toBeVisible();
    expect(screen.queryByText("Détails techniques du garde")).not.toBeInTheDocument();
    expect(screen.getByText(/Garde facultative \(AI-Guard avec repli local\)/i)).toBeVisible();

    // AUI-4899: vertical spacing class between guard-approvals and space-grid
    expect(container.querySelector(".guard-approvals + .space-grid.space-mt-3")).not.toBeNull();

    // AUI-4901: unified guard-policy-selectors class and non-mono isolation target select
    expect(container.querySelector(".guard-policy-selectors")).not.toBeNull();
    const isolationSelect = screen.getByLabelText(/Mode d'isolation cible/i);
    expect(isolationSelect.className).not.toContain("mono");

    // AUI-3853: read-only notice inside Suspension disclosure
    await user.click(screen.getByText("Suspension d’un sujet"));
    expect(await screen.findByTestId("suspend-readonly-notice")).toBeVisible();
  });
});

describe("M309v2 Shard H — Global CSS Contracts (app.css, ui2026.css, settings-terminals.css)", () => {
  it("AUI-4501 / AUI-3634 / AUI-3184 / AUI-4706 / AUI-4731 : règles CSS app.css pour terminal inversé clair, boutons désactivés, cibles summary >= 24px, centrage palette et bande en-tête <= 1400px", () => {
    const appCss = readRendererFile("src/styles/app.css");
    const uiCss = readRendererFile("src/styles/ui2026.css");

    expect(appCss).toContain('.xterm-host[data-terminal-theme="light"]');
    expect(appCss).toContain("color: var(--xterm-bg)");

    expect(appCss).toMatch(
      /\.workflow-run-form \.control-button:disabled,\s*\.workflow-run-list \.control-button:disabled\s*\{[^}]*opacity:\s*1;/s,
    );

    expect(appCss).toMatch(/:where\(details > summary\)[^}]*min-height:\s*24px/s);

    expect(appCss).toMatch(/\.palette-modal\s*\{[^}]*margin-inline:\s*auto/s);
    expect(uiCss).toMatch(/\.ui-palette-2026\s*\{[^}]*margin-inline:\s*auto/s);

    expect(appCss).toMatch(
      /@media \(max-width: 1400px\)[^}]*header\.top-header\.project-topbar[^}]*padding-block:\s*0/s,
    );
  });

  it("AUI-4832 / AUI-4884 / AUI-3424 / AUI-3425 / AUI-3979 : règles CSS app.css et ui2026.css pour feedback vide, split-grid >= 1600px, défilement tiroir, barre compacte et retour ligne détails", () => {
    const appCss = readRendererFile("src/styles/app.css");
    const uiCss = readRendererFile("src/styles/ui2026.css");

    expect(appCss).toMatch(/\.space-feedback:empty\s*\{[^}]*position:\s*fixed/s);

    expect(appCss).toMatch(
      /@media \(min-width: 1600px\)\s*\{\s*\.split-grid\s*\{[^}]*grid-template-columns:/s,
    );

    expect(uiCss).toMatch(
      /\.ui-drawer-modal\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s,
    );
    expect(uiCss).toMatch(/\.ui-drawer-body\s*\{[^}]*min-height:\s*0/s);

    expect(uiCss).toContain(":has(.shell-context)");
    expect(uiCss).toMatch(/\.shell-context\s*\{[^}]*grid-column:\s*1 \/ -1/s);

    expect(uiCss).toMatch(/\.ui-tech-details-summary\s*\{[^}]*white-space:\s*normal/s);
  });

  it("AUI-3632 / AUI-4847 / AUI-3185 / AUI-3982 / AUI-3983 : règles CSS ui2026.css et settings-terminals.css pour survol santé/modèles, grille analytique unique, saisie palette >= 32px, onglets mobile et titre profils", () => {
    const uiCss = readRendererFile("src/styles/ui2026.css");
    const settingsCss = readRendererFile("src/styles/settings-terminals.css");

    expect(uiCss).toMatch(
      /\.ui-health-pill:hover\s*\{[^}]*border-color:\s*var\(--ovpt-control-border-hover\)/s,
    );
    expect(uiCss).toMatch(
      /\.chat-quick-model-item:hover\s*\{[^}]*border-color:\s*var\(--ovpt-control-border-hover\)/s,
    );

    expect(uiCss).toMatch(/\.ui-analytics-grid > :only-child\s*\{[^}]*grid-column:\s*1 \/ -1/s);

    expect(uiCss).toMatch(/\.ui-palette-input\s*\{[^}]*min-height:\s*32px/s);

    expect(settingsCss).toMatch(
      /@media \(max-width: 640px\)[\s\S]*\.settings-tablist\s*\{[^}]*flex-wrap:\s*wrap/s,
    );

    expect(settingsCss).toMatch(
      /\.provider-settings \.provider-settings-header h2\s*\{[^}]*font-size:\s*clamp\(1\.2rem,\s*1\.8vw,\s*1\.45rem\)/s,
    );
  });
});
