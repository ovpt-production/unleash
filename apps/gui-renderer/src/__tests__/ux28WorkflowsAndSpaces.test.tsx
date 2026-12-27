// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentGovernanceActions } from "../components/AgentGovernanceActions";
import { AgentTreePanel } from "../components/AgentTreePanel";
import { TerminalPanel } from "../components/TerminalPanel";
import { WorkflowRunViewer } from "../components/WorkflowRunPanel";
import { WorkflowCreationWizard } from "../components/wizards/WorkflowCreationWizard";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { WorkflowInputFields } from "../components/workflows/WorkflowNodeFields";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import {
  WORKFLOW_TIER_PRESETS,
  buildWorkflowTierDocument,
} from "../components/workflows/workflowTierPresets";
import { decodeAgentGovernance } from "../components/hierarchyData";
import { decodeAgentTreeNodes } from "../ipc/connectedProjections";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { ParityOperationDrawer, useSpaceCommand } from "../spaces/shared";
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const RUN_ID = "00000000-0000-4000-8000-000000000102";
const AGENT_ID = "00000000-0000-4000-8000-000000000103";
const REPORT_ID = "00000000-0000-4000-8000-000000000104";
const BACKUP_ID = "00000000-0000-4000-8000-000000000105";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000001",
    watermark: null,
    result,
  };
}

function okReceipt(req: GuiCommandInput, revision = 1): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000999",
    command_id: req.command_id,
    aggregate_id: req.aggregate_id,
    accepted_at: "2026-12-26T10:00:00Z",
    new_revision: revision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: PROJECT_ID, sequence: revision },
    result_ref: null,
  };
}

function makeConfinedRuntime(): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: {
      auth_mode: "persistent_confined_ui",
      authenticated: true,
      actor_label: "alice@ovpt.fr",
      display_name: "Alice Martin",
      read_only: false,
      csrf_token: "csrf-test",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: true, remote_oauth: false },
      persistent_workspace: {
        workspace_id: "ws-1",
        tenant_id: "tenant-1",
        label: "Direction Finance",
        return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
        guardport_mode: "enforced",
        c14_relay_configured: true,
        model_profile_id: "astra-6.3",
        allow_local_api_keys: false,
      },
      data_workspace_scope: {
        workspace_id: "ws-1",
        slug: "finance",
        label: "Direction Finance",
        allow_public_workspace_read: true,
        confined: true,
        authorized_workspaces: ["finance"],
      },
    },
    persistentWorkspace: {
      workspace_id: "ws-1",
      tenant_id: "tenant-1",
      label: "Direction Finance",
      return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
      guardport_mode: "enforced",
      c14_relay_configured: true,
      model_profile_id: "astra-6.3",
      allow_local_api_keys: false,
    },
    dataWorkspaceScope: {
      workspace_id: "ws-1",
      slug: "finance",
      label: "Direction Finance",
      allow_public_workspace_read: true,
      confined: true,
      authorized_workspaces: ["finance"],
    },
    scribePublicUrl: null,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: true,
    localOnlyEnforced: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
  };
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("UX-28 & UX-07 — Workflows, Agents, Espaces & Persistance URL", () => {
  it("UX-07 / UNLEASH-UX-58 : éradique totalement l'ancien libellé interne au profit d'Audit complet multi-équipes (26 étapes)", () => {
    const forbiddenToken = ["en", "fer"].join("");
    const tier4 = WORKFLOW_TIER_PRESETS[3];
    expect(tier4?.id).toBe("tier-4-audit-26");
    expect(tier4?.title).toBe("Audit complet multi-équipes (26 étapes)");
    for (const preset of WORKFLOW_TIER_PRESETS) {
      expect(preset.tierLabel.toLowerCase()).not.toContain(forbiddenToken);
      expect(preset.title.toLowerCase()).not.toContain(forbiddenToken);
      expect(preset.workflowIdBase.toLowerCase()).not.toContain(forbiddenToken);
    }

    const transport = new FixtureTransport({
      queries: { ListProjects: okQuery({ items: [{ project_id: PROJECT_ID, name: "Atlas" }] }) },
    });
    render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={PROJECT_ID}
        onCreated={vi.fn()}
      />,
    );
    const modal = screen.getByTestId("workflow-wizard-modal");
    expect(modal.textContent).toContain("Audit complet multi-équipes (26 étapes)");
    expect(modal.textContent.toLowerCase()).not.toContain(forbiddenToken);
  });

  it("UNLEASH-UX-43 (P1) : exige une confirmation dialog accessible avant CancelRun", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetRun: okQuery({
          project_id: PROJECT_ID,
          run_id: RUN_ID,
          mission_id: "00000000-0000-4000-8000-000000000200",
          workflow_version_id: "wf.audit@1",
          definition_hash: `sha256:${"a".repeat(64)}`,
          effective_bundle_hash: `sha256:${"b".repeat(64)}`,
          state: "running",
          revision: 3,
          purpose: "operational",
          plan: null,
        }),
        GetWorkflowVersion: okQuery({}),
      },
      commands: { CancelRun: (req) => okReceipt(req, 4) },
    });

    render(<WorkflowRunViewer transport={transport} projectId={PROJECT_ID} runId={RUN_ID} />);
    await user.click(await screen.findByRole("button", { name: "Annuler l’exécution" }));
    // Premier clic : dialogue ouvert, aucune commande envoyée
    expect(screen.getByTestId("workflow-run-cancel-confirm")).toBeVisible();
    expect(transport.commands("CancelRun")).toHaveLength(0);

    // Annulation du dialogue : rien n'est envoyé (AUI-3057 : boutons explicites)
    await user.click(
      within(screen.getByTestId("workflow-run-cancel-confirm")).getByRole("button", {
        name: "Continuer l’exécution",
      }),
    );
    expect(transport.commands("CancelRun")).toHaveLength(0);

    // Confirmation explicite : commande CancelRun émise
    await user.click(screen.getByRole("button", { name: "Annuler l’exécution" }));
    await user.click(screen.getByRole("button", { name: "Arrêter cette exécution" }));
    await waitFor(() => {
      expect(transport.commands("CancelRun")).toHaveLength(1);
    });
  });

  it("UNLEASH-UX-64 : VisualWorkflowEditor demande confirmation avant suppression d'une étape et n'utilise pas <aside role=dialog>", async () => {
    const user = userEvent.setup();
    const onSourceChange = vi.fn();
    const doc = {
      body: {
        kind: "parallel",
        id: "groupe",
        join: "all",
        branches: [
          { id: "etape_a", kind: "action" },
          { id: "etape_b", kind: "action" },
          { id: "etape_c", kind: "action" },
        ],
      },
    };
    render(
      <VisualWorkflowEditor
        source={JSON.stringify(doc)}
        projectId={null}
        transport={new FixtureTransport({})}
        selectedPath="/body/branches/0"
        onSourceChange={onSourceChange}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Configurer l’étape" });
    expect(dialog.tagName).toBe("DIV");

    await user.click(screen.getByRole("button", { name: "Supprimer l’étape" }));
    expect(onSourceChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("visual-workflow-confirm-remove")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Confirmer la suppression" }));
    expect(onSourceChange).toHaveBeenCalledTimes(1);
  });

  it("UNLEASH-UX-66 : WorkflowNodeFields utilise des clés stables lors de la suppression d'une entrée", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <WorkflowInputFields
        action={false}
        suggestions={[]}
        value={{ alpha: "v1", beta: "v2" }}
        onChange={onChange}
      />,
    );
    // AUI-0765 : aria-label aligné sur le libellé visible « Retirer l’entrée … » (WCAG 2.5.3)
    await user.click(screen.getByRole("button", { name: "Retirer l’entrée alpha" }));
    expect(onChange).toHaveBeenCalledWith({ beta: "v2" });
  });

  it("UNLEASH-UX-67 / 68 : WorkflowScaleWorkbench traduit Dry-Run/GuardPort et retire aria-expanded sur Tout replier", () => {
    const doc = buildWorkflowTierDocument(WORKFLOW_TIER_PRESETS[0]);
    render(
      <WorkflowScaleWorkbench
        definition={doc}
        sourceText={JSON.stringify(doc)}
        validationStatusLabel="Valide"
        dryRunReport={{
          status: "valid",
          validationReportId: REPORT_ID,
          normalizedDigest: `sha256:${"a".repeat(64)}`,
          diagnostics: [],
        }}
        dryRunVisible
        dryRunPending={false}
        canEditProject
        onDryRun={vi.fn()}
        onCloneWorkflow={vi.fn()}
        onUpdateDocument={vi.fn()}
        onImportWorkflowJson={vi.fn()}
      />,
    );
    // AUI-0770, AUI-0773 & AUI-0774 : « Simuler le workflow » et séparation validation structurelle vs garde observée
    expect(screen.getByTestId("workflow-dry-run-button")).toHaveTextContent("Simuler le workflow");
    expect(screen.getByTestId("workflow-dry-run-card")).toHaveTextContent(
      "Validation structurelle",
    );
    expect(screen.getByTestId("workflow-dry-run-card").textContent).not.toContain("GuardPort");
    expect(screen.getByTestId("workflow-collapse-all")).not.toHaveAttribute("aria-expanded");
  });

  it("UNLEASH-UX-93 / 94 : OverviewSpace en mode entreprise confiné marque l'étape modèle IA prête sans CTA CLI et calcule étape 3", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({ items: [] }),
        GetOverview: okQuery({
          projects_count: 0,
          active_goals_count: 1,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [] }),
        GetDaemonStatus: okQuery({ mode: "ready", resync_state: "synced" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
      },
    });
    render(
      <RuntimeContext.Provider value={makeConfinedRuntime()}>
        <OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    const quickstart = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    expect(quickstart).toHaveTextContent(/Gouverné par l’entreprise/i);
    expect(
      within(quickstart).queryByRole("button", { name: /Configurer un modèle IA/i }),
    ).toBeNull();
    const steps = quickstart.querySelectorAll("li.overview-quickstart-step");
    // AUI-3102 & AUI-3103 : sans profil qualifié ni exécution/automatisation/conversation, les étapes 1 et 3 restent à faire
    expect(steps[0]).toHaveAttribute("data-done", "false");
    expect(steps[2]).toHaveAttribute("data-done", "false");
    expect(screen.queryByText("Raccourcis des espaces")).toBeNull();
  });

  it("UNLEASH-UX-131 : ParityOperationDrawer est masqué en mode persistent_confined_ui", () => {
    const transport = new FixtureTransport({});
    const { container } = render(
      <RuntimeContext.Provider value={makeConfinedRuntime()}>
        <ParityOperationDrawer spaceId="overview" transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByText("Commandes avancées")).toBeNull();
  });

  it("UNLEASH-UX-106 : WorkflowDraftsSection affiche 'Espace :' sans franglais 'Workspace :'", () => {
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
    });
    render(
      <RuntimeContext.Provider value={makeConfinedRuntime()}>
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_ID}
          onNavigateRuns={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const badge = screen.getByTestId("workflow-workspace-scope-badge");
    expect(badge.textContent).toContain("Espace : Direction Finance");
    expect(badge.textContent).not.toContain("Workspace :");
  });

  it("UNLEASH-UX-109 / UX-30 : WorkflowsSpace persiste ?tab=drafts dans l'URL et affiche un titre visible", () => {
    window.history.replaceState(null, "", "/workflows?tab=drafts");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({ items: [{ project_id: PROJECT_ID, name: "Atlas" }] }),
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
    });
    render(<WorkflowsSpace transport={transport} />);
    const heading = screen.getByRole("heading", { name: "Workflows · Brouillons & Validation" });
    expect(heading).toBeVisible();
    expect(heading.className).not.toContain("sr-only");
    expect(window.location.search).toContain("tab=drafts");
  });

  it("UNLEASH-UX-36 / 37 : TerminalPanel utilise un id dynamique et explique le bouton Envoyer désactivé sans bail", () => {
    const transport = new FixtureTransport({});
    render(
      <TerminalPanel
        transport={transport}
        showInput
        terminal={{
          projectId: PROJECT_ID,
          terminalId: "term-1",
          processRunUuid: "proc-1",
          worktree: "/workspace/work",
          attached: true,
          leaseId: null,
          fence: 1,
          initialLines: ["prêt"],
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Envoyer au terminal" })).toBeDisabled();
    expect(screen.getByText(/Session interactive non acquise/i)).toBeVisible();
  });

  it("UNLEASH-UX-16 / 18 : AgentGovernanceActions confirme la révocation et AgentTreePanel affiche un état vide sur filtre", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      commands: { RevokeSubject: (req) => okReceipt(req, 13) },
    });
    function Harness() {
      const command = useSpaceCommand(transport);
      return (
        <AgentGovernanceActions
          agentId={AGENT_ID}
          governance={decodeAgentGovernance({
            status: "active",
            scope_kind: "project",
            scope_id: PROJECT_ID,
            revision: 12,
            reason: null,
            guard_propagation_state: "pending_propagation",
          })}
          globalGovernance={null}
          command={command}
          fresh
        />
      );
    }
    render(<Harness />);
    expect(screen.getByText(/propagation en cours/i)).toBeVisible();
    await user.type(
      screen.getByRole("textbox", { name: "Motif de la modification d’accès" }),
      "Révocation audit",
    );
    await user.click(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" }));
    expect(screen.getByTestId("agent-revoke-confirm")).toBeVisible();
    expect(transport.commands("RevokeSubject")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Confirmer la révocation de cet agent" }));
    await waitFor(() => {
      expect(transport.commands("RevokeSubject")).toHaveLength(1);
    });

    const nodes = decodeAgentTreeNodes({
      items: [{ agent_id: "a", name: "Alpha", level: "n_plus2", state: "active" }],
    });
    render(
      <AgentTreePanel agents={nodes} pool={null} selectedAgentId="a" onSelectAgent={vi.fn()} />,
    );
    await user.type(screen.getByTestId("agent-filter-input"), "introuvable");
    expect(screen.getByTestId("agents-filter-empty-state")).toBeVisible();
  });

  it("UNLEASH-UX-83 / 97 / 133 : KnowledgeSpace, ReportsSpace et BackupsPanel synchronisent leurs filtres/sélections dans l'URL", async () => {
    window.history.replaceState(null, "", "/knowledge?q=factures&kind=document");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({ items: [{ project_id: PROJECT_ID, name: "Atlas" }] }),
        SearchKnowledge: okQuery({
          entries: [],
          freshness: "fresh",
          coverage: "complete",
          next_cursor: "cursor-2",
        }),
        ListWorktrees: okQuery({ items: [] }),
        GetWorkspaceDiff: okQuery({ kind: "empty" }),
        ListReports: okQuery([
          {
            report_id: REPORT_ID,
            title: "Bilan",
            scope: "project",
            status: "complete",
            revision: 1,
          },
        ]),
        SearchAutomations: okQuery({ items: [] }),
        SearchEvents: okQuery({
          items: [
            {
              event_type: "BackupRequested",
              aggregate_id: BACKUP_ID,
              occurred_at: "2026-12-26T08:00:00Z",
              payload: { backup_id: BACKUP_ID },
            },
          ],
        }),
        GetBackupManifest: okQuery({
          backup_id: BACKUP_ID,
          state: "validated",
          action_state: "approval_required",
          lineage_status: "current",
          manifest_digest: `sha256:${"c".repeat(64)}`,
        }),
      },
    });
    const k = render(<KnowledgeSpace transport={transport} />);
    await waitFor(() => {
      expect(window.location.search).toContain("q=factures");
      expect(window.location.search).toContain("kind=document");
    });
    k.unmount();

    window.history.replaceState(null, "", `/reports?report=${REPORT_ID}&reportFormat=json`);
    const r = render(<ReportsSpace transport={transport} diff={null} reportAst={null} />);
    await waitFor(() => {
      expect(window.location.search).toContain(`report=${REPORT_ID}`);
      expect(window.location.search).toContain("reportFormat=json");
    });
    r.unmount();

    window.history.replaceState(null, "", `/activity?backup=${BACKUP_ID}`);
    render(<BackupsPanel transport={transport} />);
    expect(await screen.findByText(/Approbation humaine sécurisée requise/i)).toBeVisible();
    expect(document.body.textContent).not.toContain("GuardPort");
    fireEvent.click(screen.getByText("Détails techniques de la sauvegarde"));
    expect(screen.getByText("Approbation sécurisée")).toBeVisible();
  });
});
