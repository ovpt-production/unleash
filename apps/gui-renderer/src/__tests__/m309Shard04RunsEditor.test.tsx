// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetAllocationChart } from "../components/charts/BudgetAllocationChart";
import { ModelCostComparisonChart } from "../components/charts/ModelCostComparisonChart";
import { OverviewActivityChart } from "../components/charts/OverviewActivityChart";
import { ProviderFleetChart } from "../components/charts/ProviderFleetChart";
import { WorkflowRunFlowChart } from "../components/charts/WorkflowRunFlowChart";
import { WorkflowRunCreateForm } from "../components/WorkflowRunCreateForm";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import { PublishedWorkflowGraph } from "../components/workflows/PublishedWorkflowGraph";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import {
  WorkflowGuardFields,
  WorkflowInputFields,
} from "../components/workflows/WorkflowNodeFields";
import { WorkflowRoleContract } from "../components/workflows/WorkflowRoleContract";
import type { WorkflowGraphData } from "../components/workflows/workflowGraphModel";
import { ProjectContext } from "../ipc/projectContext";
import type { ProviderProfileRow } from "../ipc/providerProfileViews";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJECT_A = uuid(101);
const PROJECT_B = uuid(102);
const MISSION_1 = uuid(201);
const VERSION_1 = uuid(301);
const RUN_1 = uuid(401);
const DIGEST_1 = `sha256:${"a".repeat(64)}`;
const SCOPE_1 = `sha256:${"b".repeat(64)}`;

function queryResp(result: unknown): QueryResponse {
  return {
    request_id: uuid(900),
    watermark: { stream_id: uuid(901), sequence: 1 },
    result,
  };
}

function receipt(
  commandId: string,
  aggregateId: string,
  state: CommandReceipt["state"] = "completed",
  extra: Partial<CommandReceipt> = {},
): CommandReceipt {
  return {
    receipt_id: uuid(950),
    command_id: commandId,
    accepted_at: "2026-12-27T12:00:00Z",
    aggregate_id: aggregateId,
    new_revision: 1,
    operation_id: null,
    state,
    event_cursor: { stream_id: uuid(901), sequence: 1 },
    result_ref: null,
    ...extra,
  };
}

function makeRuntime(readOnly: boolean): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: {
      auth_mode: "oidc",
      authenticated: true,
      actor_label: readOnly ? "oidc:viewer" : "oidc:operator",
      display_name: readOnly ? "Claire Lectrice" : "Alice Opératrice",
      read_only: readOnly,
      csrf_token: "csrf-token",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: true,
      capabilities: { secret_write_only: false, remote_oauth: false },
    },
    persistentWorkspace: null,
    scribePublicUrl: null,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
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

function makeProfile(id: string, overrides: Partial<ProviderProfileRow> = {}): ProviderProfileRow {
  return {
    id,
    version: 1,
    reference: `provider-profile:${id}:1`,
    provider: "ollama",
    model: id,
    dataLocality: "local_only",
    placementClass: "local_loopback",
    tls: null,
    maxInflight: 4,
    extraHeaders: {},
    declaredCapabilities: [],
    qualification: "required",
    subjectStatus: null,
    ...overrides,
  };
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

describe("M309 Shard 04 — Charts (AUI-0707, AUI-0708, AUI-0709, AUI-0710, AUI-0711, AUI-0712, AUI-1012, AUI-2943, AUI-0832)", () => {
  it("AUI-0710, AUI-0711, AUI-0712, AUI-2943, AUI-0832: WorkflowRunFlowChart honest batch cursor, FR aria-label, plural, truncated coverage, pill title", () => {
    const { rerender } = render(
      <WorkflowRunFlowChart
        runId={RUN_1}
        state="running"
        stepCount={3}
        batchProcessed={10}
        batchTotal={10}
        batchPhase="after_batch"
        liveSteps={[
          { id: "s1", label: "Collecte des données", state: "succeeded" },
          { id: "s2", label: "Contrôle final", state: "running", detail: "lot 1" },
          { id: "s3", label: "Archivage", state: "pending" },
        ]}
      />,
    );

    // AUI-0711: French accessible state label (never raw English "running")
    const figure = screen.getByTestId("workflow-run-flow-chart");
    expect(figure).toHaveAttribute("aria-label", "Progression du workflow : état En cours");

    // AUI-0712: Consistent French singular/plural accord
    expect(screen.getByText("1 étape terminée sur 3")).toBeVisible();

    // AUI-0710: Cursor-only batch displays Parcourus / Restants (not Réussis / Échoués) + after_batch note
    const ticks = Array.from(document.querySelectorAll("svg text")).map((n) =>
      n.textContent.trim(),
    );
    expect(ticks).toContain("Parcourus");
    expect(ticks).toContain("Restants");
    expect(ticks).not.toContain("Réussis");
    expect(ticks).not.toContain("Échoués");
    expect(screen.getByTestId("workflow-run-batch-phase-note")).toBeVisible();

    // AUI-0832: Live step pill title includes step.label
    const pill = document.querySelector('li[data-step-id="s2"]');
    expect(pill?.getAttribute("title")).toContain("Contrôle final");
    expect(pill?.getAttribute("title")).toContain("En cours");

    // AUI-2943: Truncated steps_coverage hides misleading global percentage and shows warning
    rerender(
      <WorkflowRunFlowChart
        runId={RUN_1}
        state="failed"
        stepCount={3}
        stepsCoverageTruncated
        liveSteps={[
          { id: "s1", label: "Étape 1", state: "succeeded" },
          { id: "s2", label: "Étape 2", state: "succeeded" },
        ]}
      />,
    );
    expect(screen.getByTestId("workflow-run-flow-chart")).toHaveAttribute(
      "aria-label",
      "Progression du workflow : état Échec",
    );
    expect(screen.getByTestId("workflow-run-flow-coverage-warning")).toBeVisible();
    expect(screen.getByText(/2 étapes observées terminées \(couverture partielle\)/)).toBeVisible();
    expect(screen.getByTestId("workflow-run-progress-bar")).not.toHaveAttribute("aria-valuenow");
  });

  it("AUI-0707: ModelCostComparisonChart always renders full-name table even without label collisions", () => {
    const longUnique = makeProfile("modele-souverain-tres-long-unique-v2", {
      placementClass: "external_cloud",
      dataLocality: "approved_remote",
      qualification: "qualified",
    });
    render(<ModelCostComparisonChart profiles={[longUnique]} />);
    const table = screen.getByRole("table", { name: "Tarifs indicatifs en USD / 1M jetons" });
    expect(within(table).getByText("modele-souverain-tres-long-unique-v2")).toBeVisible();
  });

  it("AUI-0708: OverviewActivityChart distinguishes loading, error and unknown from 0/0", () => {
    const baseData = [{ label: "Projets", count: 2, tone: "primary" as const }];
    const { rerender } = render(
      <OverviewActivityChart
        data={baseData}
        qualifiedModels={null}
        totalModels={null}
        modelsStatus="loading"
      />,
    );
    expect(screen.getByText("Inventaire des modèles en cours…")).toBeVisible();

    rerender(
      <OverviewActivityChart
        data={baseData}
        qualifiedModels={null}
        totalModels={null}
        modelsStatus="error"
      />,
    );
    expect(screen.getByText("Inventaire des modèles indisponible")).toBeVisible();

    rerender(<OverviewActivityChart data={baseData} qualifiedModels={null} totalModels={null} />);
    expect(screen.getByText("Inventaire des modèles inconnu")).toBeVisible();

    rerender(
      <OverviewActivityChart
        data={baseData}
        qualifiedModels={0}
        totalModels={0}
        modelsStatus="ready"
      />,
    );
    expect(screen.getByText("0/0 modèles prêts")).toBeVisible();
  });

  it("AUI-0709: ProviderFleetChart separates unchecked profiles from explicitly pending profiles", () => {
    const profiles = [
      makeProfile("p1", { qualification: "not_required" }),
      makeProfile("p2", { qualification: "required" }),
      makeProfile("p3", { qualification: "required" }),
      makeProfile("p4", { qualification: "required" }),
    ];
    render(
      <ProviderFleetChart
        profiles={profiles}
        qualifiedReferences={new Set(["provider-profile:p2:1"])}
        checkedReferences={new Set(["provider-profile:p2:1", "provider-profile:p3:1"])}
      />,
    );
    expect(screen.getByText("Prêts : 2")).toBeVisible();
    expect(screen.getByText("À qualifier : 1")).toBeVisible();
    expect(screen.getByText("Non vérifiés : 1")).toBeVisible();
  });

  it("AUI-1012: BudgetAllocationChart formats axis ticks in fr-FR without JS exponential notation", () => {
    render(<BudgetAllocationChart previewLimitMicros={1} modelPolicyCount={1} />);
    const ticks = Array.from(document.querySelectorAll("svg text")).map((n) => n.textContent);
    expect(ticks.some((t) => /e-/i.test(t))).toBe(false);
    expect(ticks.some((t) => t.startsWith("$"))).toBe(false);
    expect(ticks.some((t) => t.includes("$US"))).toBe(true);
  });
});

describe("M309 Shard 04 — WorkflowRunCreateForm & PreparationFields (AUI-0749 P1, AUI-0748, AUI-0757, AUI-0759)", () => {
  it("AUI-0749 (P1): blocked CreateRun receipt keeps the form editable in place instead of trapping in GetRun", async () => {
    const user = userEvent.setup();
    const bus = new FixtureTransport({
      queries: {
        ListWorkflows: () =>
          queryResp({
            items: [
              {
                workflow_version_id: VERSION_1,
                workflow_id: "wf.demo",
                version: 1,
                digest: DIGEST_1,
                status: "published",
              },
            ],
            next_cursor: null,
          }),
        ListMissions: () =>
          queryResp({
            items: [
              {
                mission_id: MISSION_1,
                project_id: PROJECT_A,
                owner_kind: "user",
                state: "active",
                title: "Mission Alpha",
                revision: 2,
              },
            ],
            next_cursor: null,
          }),
        SearchEvents: () =>
          queryResp({
            items: [
              {
                event_type: "MissionAssigned",
                project_id: PROJECT_A,
                aggregate_id: MISSION_1,
                aggregate_revision: 2,
                payload: { scope_ref: SCOPE_1 },
              },
            ],
          }),
      },
      commands: {
        CreateRun: (cmd) => receipt(cmd.command_id, cmd.aggregate_id, "blocked"),
      },
    });

    render(
      <WorkflowRunCreateForm
        projectId={PROJECT_A}
        transport={bus}
        onConsult={vi.fn()}
        onConfirmed={vi.fn()}
      />,
    );

    await user.click(screen.getByText("Préparer une exécution"));
    const submitBtn = await screen.findByRole("button", { name: "Préparer l’exécution" });
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });
    await user.click(submitBtn);

    expect(await screen.findByRole("alert")).toHaveTextContent(/Préparation bloquée/);
    expect(bus.queries("GetRun")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Préparer l’exécution" })).toBeVisible();
  });

  it("AUI-0748: read-only session hides CreateRun form and explains consultation mode", () => {
    const bus = new FixtureTransport();
    render(
      <RuntimeContext.Provider value={makeRuntime(true)}>
        <WorkflowRunCreateForm
          projectId={PROJECT_A}
          transport={bus}
          onConsult={vi.fn()}
          onConfirmed={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByText(/indisponible en session lecture seule/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Préparer l’exécution/ })).toBeNull();
  });

  it("AUI-0757 & AUI-0759: predecessor has stable ref & search keywords, and expert draft survives round-trip", async () => {
    const user = userEvent.setup();
    const bus = new FixtureTransport({
      queries: {
        ListWorkflows: () =>
          queryResp({
            items: [
              {
                workflow_version_id: VERSION_1,
                workflow_id: "wf.factures",
                version: 3,
                digest: DIGEST_1,
                status: "published",
              },
            ],
            next_cursor: null,
          }),
        ListMissions: () =>
          queryResp({
            items: [
              {
                mission_id: MISSION_1,
                project_id: PROJECT_A,
                owner_kind: "user",
                state: "active",
                title: "Clôture",
                revision: 1,
              },
            ],
            next_cursor: null,
          }),
        SearchEvents: () =>
          queryResp({
            items: [
              {
                event_type: "MissionAssigned",
                project_id: PROJECT_A,
                aggregate_id: MISSION_1,
                aggregate_revision: 1,
                payload: { scope_ref: SCOPE_1 },
              },
            ],
          }),
        ListRuns: () =>
          queryResp({
            project_id: PROJECT_A,
            items: [
              {
                run_id: RUN_1,
                mission_id: MISSION_1,
                workflow_version_id: VERSION_1,
                state: "succeeded",
              },
            ],
            next_cursor: null,
          }),
      },
    });

    render(
      <WorkflowRunCreateForm
        projectId={PROJECT_A}
        transport={bus}
        onConsult={vi.fn()}
        onConfirmed={vi.fn()}
      />,
    );

    await user.click(screen.getByText("Préparer une exécution"));
    await screen.findByText(/Périmètre de la mission repris/);

    // AUI-0757: Predecessor option includes workflow label and stable short ref (searchable by run_id)
    await user.click(screen.getByText("Exécution précédente (facultatif)"));
    const predInput = await screen.findByRole("combobox", { name: "Exécution précédente" });
    await user.type(predInput, RUN_1);
    const predOption = await screen.findByRole("option", {
      name: new RegExp(`Wf factures · v3 · Terminé · #${RUN_1.slice(-8)}`),
    });
    expect(predOption).toBeVisible();
    await user.click(predOption);

    // AUI-0759: Round-trip Expert -> Guided -> Expert preserves custom values
    await user.click(screen.getByRole("button", { name: "Mode avancé" }));
    const wfInput = screen.getByLabelText("Identifiant du workflow");
    await user.clear(wfInput);
    await user.type(wfInput, "wf.custom.expert");
    await user.click(screen.getByRole("button", { name: "Retour à la préparation guidée" }));
    expect(screen.getByText(/références saisies en mode avancé restent conservées/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Mode avancé" }));
    expect(screen.getByLabelText("Identifiant du workflow")).toHaveValue("wf.custom.expert");
  });
});

describe("M309 Shard 04 — WorkflowRunPanel (AUI-0751 P1, AUI-0752 P1, AUI-0750, AUI-0753, AUI-0754, AUI-0755, AUI-0756, AUI-3056, AUI-3057, AUI-3058, AUI-3059, AUI-3060)", () => {
  it("AUI-0751 (P1): locks run controls after outcome_unknown until receipt is inspected and explicitly unlocked", async () => {
    const user = userEvent.setup();
    const bus = new FixtureTransport({
      queries: {
        ListRuns: () =>
          queryResp({
            project_id: PROJECT_A,
            coverage: { status: "complete" },
            items: [{ run_id: RUN_1, workflow_version_id: "wf.audit", state: "running" }],
            next_cursor: null,
          }),
        ListWorkflows: () => queryResp({ items: [], next_cursor: null }),
        GetRun: () =>
          queryResp({
            project_id: PROJECT_A,
            run_id: RUN_1,
            state: "running",
            purpose: "operational",
            revision: 4,
            mission_id: MISSION_1,
            workflow_version_id: "wf.audit",
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          }),
        GetCommandReceipt: ({ payload }) =>
          queryResp({
            lineage_status: "current",
            receipt: {
              state: "accepted",
              command_id: String(payload.command_id),
              aggregate_id: RUN_1,
            },
          }),
      },
      commands: {
        PauseRun: () => {
          throw Object.assign(new Error("Délai dépassé"), {
            code: "OutcomeUnknown",
            retry_class: "after_reconciliation",
          });
        },
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={bus} />
      </ProjectContext.Provider>,
    );

    const openBtn = await screen.findByRole("button", {
      name: new RegExp(`Ouvrir Wf audit · En cours · ${RUN_1.slice(-8)}`),
    });
    await user.click(openBtn);

    const pauseBtn = await screen.findByRole("button", { name: "Mettre en pause" });
    await user.click(pauseBtn);

    // Controls are locked after OutcomeUnknown
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Annuler l’exécution" })).toBeDisabled();
    });
    expect(screen.getByText(/Commandes verrouillées tant que le reçu/i)).toBeVisible();

    // Inspect receipt then unlock
    await user.click(screen.getByRole("button", { name: /Inspecter le reçu/i }));
    const unlockBtn = await screen.findByRole("button", {
      name: "Réactualiser et déverrouiller les commandes",
    });
    await user.click(unlockBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeEnabled();
    });
  });

  it("AUI-0752 (P1), AUI-3056, AUI-3057: cancel dialog names target, uses distinct labels, and auto-closes when run finishes", async () => {
    const user = userEvent.setup();
    let runState = "running";
    const bus = new FixtureTransport({
      queries: {
        ListRuns: () =>
          queryResp({
            project_id: PROJECT_A,
            coverage: { status: "complete" },
            items: [{ run_id: RUN_1, workflow_version_id: "wf.cloture", state: runState }],
            next_cursor: null,
          }),
        ListWorkflows: () => queryResp({ items: [], next_cursor: null }),
        GetRun: () =>
          queryResp({
            project_id: PROJECT_A,
            run_id: RUN_1,
            state: runState,
            purpose: "operational",
            revision: runState === "running" ? 2 : 3,
            mission_id: MISSION_1,
            workflow_version_id: "wf.cloture",
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          }),
      },
      commands: {
        CancelRun: (cmd) => receipt(cmd.command_id, cmd.aggregate_id, "accepted"),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={bus} daemonReady />
      </ProjectContext.Provider>,
    );

    await user.click(await screen.findByRole("button", { name: /Ouvrir Wf cloture/ }));
    await user.click(await screen.findByRole("button", { name: "Annuler l’exécution" }));

    // AUI-0752 & AUI-3057: Zero CancelRun sent on first click; dialog names target with distinct labels
    expect(bus.commands("CancelRun")).toHaveLength(0);
    const dialog = screen.getByTestId("workflow-run-cancel-confirm");
    expect(dialog).toHaveTextContent(/Wf cloture/);
    expect(within(dialog).getByRole("button", { name: "Arrêter cette exécution" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Continuer l’exécution" })).toBeVisible();

    // AUI-3056: Run transitions to succeeded while dialog is open -> auto-closes with notice
    runState = "succeeded";
    await waitFor(
      () => {
        expect(screen.queryByTestId("workflow-run-cancel-confirm")).toBeNull();
      },
      { timeout: 2000 },
    );
    expect(await screen.findByText(/n’est plus annulable/i)).toBeVisible();
    expect(bus.commands("CancelRun")).toHaveLength(0);
  });

  it("AUI-0750, AUI-0753, AUI-0756, AUI-3059, AUI-3060: consistent French terms, fallback filter match, empty filter state, detail error retry", async () => {
    const user = userEvent.setup();
    let failGetRun = true;
    const bus = new FixtureTransport({
      queries: {
        ListRuns: () =>
          queryResp({
            project_id: PROJECT_A,
            coverage: { status: "complete" },
            items: [{ run_id: RUN_1, workflow_version_id: VERSION_1, state: "running" }],
            next_cursor: null,
          }),
        ListWorkflows: () => queryResp({ items: [], next_cursor: null }),
        GetRun: () => {
          if (failGetRun) throw new Error("Incident temporaire");
          return queryResp({
            project_id: PROJECT_A,
            run_id: RUN_1,
            state: "running",
            purpose: "operational",
            revision: 1,
            mission_id: MISSION_1,
            workflow_version_id: VERSION_1,
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          });
        },
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={bus} onCreateWorkflow={vi.fn()} />
      </ProjectContext.Provider>,
    );

    // AUI-0750: "Exécutions du projet" region
    const listRegion = await screen.findByRole("region", { name: "Exécutions du projet" });

    // AUI-3059: Filtering by visible fallback name "Exécution 1" keeps the row visible
    const filterInput = within(listRegion).getByLabelText("Filtrer par nom ou état");
    await user.type(filterInput, "Exécution 1");
    expect(
      within(listRegion).getByRole("button", {
        name: `Ouvrir Exécution 1 · En cours · ${RUN_1.slice(-8)}`,
      }),
    ).toBeVisible();

    // AUI-3060: Unmatched text filter shows clear-filter action instead of "Créer un workflow guidé"
    await user.clear(filterInput);
    await user.type(filterInput, "introuvable-xyz");
    expect(screen.getByText("Aucune exécution ne correspond à ce filtre.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Créer un workflow guidé" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Effacer les filtres" }));

    // AUI-0756: Initial GetRun error offers targeted retry button
    await user.click(
      within(listRegion).getByRole("button", {
        name: `Ouvrir Exécution 1 · En cours · ${RUN_1.slice(-8)}`,
      }),
    );
    const retryBtn = await screen.findByRole("button", { name: "Relire l’exécution" });
    failGetRun = false;
    await user.click(retryBtn);
    expect(await screen.findByRole("region", { name: "Détail de l’exécution" })).toBeVisible();
  });

  it("AUI-0754, AUI-0755, AUI-3058: project switch never reuses URL run across projects and selection wrapper is not aria-live spam", async () => {
    window.history.replaceState({}, "", `/?run=${RUN_1}&runProject=${PROJECT_A}`);
    const bus = new FixtureTransport({
      queries: {
        ListRuns: ({ project_id }) =>
          queryResp({
            project_id,
            coverage: { status: "complete" },
            items: [],
            next_cursor: null,
          }),
        GetRun: ({ project_id, payload }) =>
          queryResp({
            project_id,
            run_id: payload.run_id,
            state: "running",
            purpose: "operational",
            revision: 1,
            mission_id: MISSION_1,
            workflow_version_id: "wf.demo",
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          }),
      },
    });

    const { rerender } = render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={bus} />
      </ProjectContext.Provider>,
    );

    const selection = await screen.findByRole("group", { name: "Exécution sélectionnée" });
    // AUI-0755: Outer selection group is not an aria-live container
    expect(selection).not.toHaveAttribute("aria-live");
    await screen.findByRole("region", { name: "Détail de l’exécution" });
    expect(window.location.search).toContain(`run=${RUN_1}`);
    expect(window.location.search).toContain(`runProject=${PROJECT_A}`);

    // AUI-3058: Switching project clears selection and never queries GetRun(PROJECT_B, RUN_1)
    rerender(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_B, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={bus} />
      </ProjectContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Détail de l’exécution" })).toBeNull();
    });
    expect(bus.queries("GetRun").some((q) => q.request.project_id === PROJECT_B)).toBe(false);
  });
});

describe("M309 Shard 04 — WorkflowGraph (AUI-0760, AUI-0761, AUI-0762, AUI-0763, AUI-2941)", () => {
  it("AUI-0760, AUI-0761, AUI-0762, AUI-2941: zoom bounds, accessible zoom name, low-zoom list, and list/string value disambiguation", async () => {
    const user = userEvent.setup();
    const graph: WorkflowGraphData = {
      fromDefinition: true,
      nodes: [
        {
          id: "n1",
          label: "Étape Test",
          kind: "task",
          column: 0,
          row: 0,
          inputs: {
            texte: "Nord, Sud",
            listeDeux: ["Nord", "Sud"],
            listeVirgule: ["Nord, Sud"],
            listeVide: [],
            elementVide: [""],
          },
        },
        { id: "n2", label: "Fin", kind: "output", column: 1, row: 0 },
      ],
      edges: [{ from: "n1", to: "n2", label: "suivant" }],
    };

    render(<WorkflowGraph graph={graph} title="Graphe test" />);

    // AUI-0762: Reset button accessible name includes percentage
    const resetBtn = screen.getByRole("button", { name: /100 % — Réinitialiser la vue du graphe/ });
    expect(resetBtn).toBeVisible();

    // AUI-0761: 4 clicks on "-" reach exact 20 % and disable "-" immediately
    const zoomOut = screen.getByRole("button", { name: "Réduire le graphe" });
    for (let i = 0; i < 4; i += 1) {
      await user.click(zoomOut);
    }
    expect(zoomOut).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /20 % — Réinitialiser la vue du graphe/ }),
    ).toBeVisible();

    // AUI-0760: Low zoom marks nodes & exposes accessible step list
    expect(document.querySelector('[data-workflow-node="n1"]')).toHaveAttribute(
      "data-low-zoom",
      "true",
    );
    expect(screen.getByText("Liste accessible des étapes (2)")).toBeVisible();

    // 5 clicks on "+" from 100 % reach exact 200 % and disable "+" immediately
    await user.click(screen.getByRole("button", { name: /20 % — Réinitialiser la vue du graphe/ }));
    const zoomIn = screen.getByRole("button", { name: "Agrandir le graphe" });
    for (let i = 0; i < 5; i += 1) {
      await user.click(zoomIn);
    }
    expect(zoomIn).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /200 % — Réinitialiser la vue du graphe/ }),
    ).toBeVisible();

    // AUI-2941: All 5 string/list representations are distinct in the inspector
    await user.click(screen.getByRole("button", { name: /Étape Test · Étape agent/ }));
    const inspector = screen.getByTestId("workflow-graph-inspector");
    expect(within(inspector).getByText("Nord, Sud")).toBeVisible();
    expect(within(inspector).getByText("Liste (2 éléments) : « Nord » · « Sud »")).toBeVisible();
    expect(within(inspector).getByText("Liste (1 élément) : « Nord, Sud »")).toBeVisible();
    expect(within(inspector).getByText("Liste vide (0 élément)")).toBeVisible();
    expect(within(inspector).getByText("Liste (1 élément) : « » (texte vide)")).toBeVisible();
  });

  it("AUI-0763: Ajuster à la vue anchors on awaiting_approval active step in a wide graph", async () => {
    const user = userEvent.setup();
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      id: `step-${String(i)}`,
      label: `Étape ${String(i + 1)}`,
      kind: "task" as const,
      column: i,
      row: 0,
      state: i === 11 ? "awaiting_approval" : "succeeded",
    }));
    const { container } = render(
      <WorkflowGraph graph={{ nodes, edges: [] }} title="Graphe long" />,
    );
    const canvas = container.querySelector(".workflow-graph-canvas") as HTMLDivElement;
    Object.defineProperty(canvas, "clientWidth", { value: 300, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 240, configurable: true });

    await user.click(screen.getByRole("button", { name: "Ajuster à la vue" }));
    expect(screen.getByRole("status")).toHaveTextContent(/centrée sur Étape 12/);
  });
});

describe("M309 Shard 04 — VisualWorkflowEditor & WorkflowNodeFields (AUI-3055 P1, AUI-0899 P1, AUI-0764, AUI-0765, AUI-0766, AUI-0894, AUI-0895, AUI-0896, AUI-0897, AUI-0898, AUI-2880, AUI-2881, AUI-3076)", () => {
  it("AUI-3055 (P1): editing path inside compound all/any guard preserves input DOM node and focus across keystrokes", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [guard, setGuard] = useState<Record<string, unknown>>({
        op: "all",
        terms: [
          { op: "exists", path: "/input/a" },
          { op: "any", terms: [{ op: "eq", path: "/input/b", value: true }] },
        ],
      });
      return <WorkflowGuardFields value={guard} onChange={setGuard} label="Résultat attendu" />;
    }
    render(<Harness />);
    const pathInputs = screen.getAllByLabelText("Chemin de la donnée");
    const firstInput = pathInputs[0] as HTMLInputElement;
    await user.click(firstInput);
    await user.type(firstInput, "bc");
    expect(screen.getAllByLabelText("Chemin de la donnée")[0]).toBe(firstInput);
    expect(firstInput).toHaveFocus();
    expect(firstInput).toHaveValue("/input/abc");
  });

  it("AUI-0764, AUI-0765, AUI-0766: invalid numeric stays visible on blur with alert, remove button uses 'Retirer' and offers local undo", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [inputs, setInputs] = useState<Record<string, unknown>>({
        seuil: 12,
        cible: { source: "path", path: "/input/doc" },
      });
      return (
        <WorkflowInputFields value={inputs} action={false} suggestions={[]} onChange={setInputs} />
      );
    }
    render(<Harness />);

    // AUI-0764: invalid numeric kept on blur with aria-invalid + alert
    const numInput = screen.getByLabelText("Valeur de seuil");
    await user.type(numInput, "x");
    fireEvent.blur(numInput);
    expect(numInput).toHaveValue("12x");
    expect(numInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(/Valeur numérique invalide/);

    // AUI-0765 & AUI-0766: Accessible name starts with "Retirer" + one-click undo restores exact data
    await user.click(screen.getByRole("button", { name: "Retirer l’entrée cible" }));
    expect(screen.queryByRole("button", { name: "Retirer l’entrée cible" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Annuler le retrait" }));
    expect(screen.getByRole("button", { name: "Retirer l’entrée cible" })).toBeVisible();
  });

  it("AUI-0894, AUI-0898, AUI-2880, AUI-2881, AUI-0899, AUI-3076: scoped Escape, numeric bounds, 128-char & duplicate step ID guards, and cleared delete confirm", async () => {
    const user = userEvent.setup();
    const initialSource = JSON.stringify({
      schema_version: "unleash.workflow.v1.2",
      body: {
        id: "seq.main",
        kind: "sequence",
        steps: [
          {
            id: "alpha",
            kind: "task",
            binding: "",
            task_type: "execute_skill",
            scope_key: "workspace",
            inputs: {},
            timeout_seconds: 60,
            max_attempts: 1,
          },
          {
            id: "beta",
            kind: "action",
            operation: { id: "op.test", version: 1 },
            contract_profile: { id: "c.test", version: 1 },
            scope_key: "workspace",
            inputs: { data: { source: "path", path: "/results/alpha/outputs" } },
            timeout_seconds: 30,
            max_attempts: 1,
          },
        ],
      },
    });
    let latestSource = initialSource;
    const bus = new FixtureTransport({
      queries: {
        SearchRoles: () => queryResp({ items: [], next_cursor: null }),
      },
    });

    function Harness() {
      const [src, setSrc] = useState(initialSource);
      return (
        <div>
          <input aria-label="Champ extérieur" />
          <VisualWorkflowEditor
            source={src}
            onSourceChange={(next) => {
              latestSource = next;
              setSrc(next);
            }}
            transport={bus}
            projectId={PROJECT_A}
          />
        </div>
      );
    }

    render(<Harness />);
    await user.click(screen.getByRole("button", { name: /Alpha · Étape agent/ }));
    expect(screen.getByRole("dialog", { name: "Configurer l’étape" })).toBeVisible();

    // AUI-0894: Escape outside editor must NOT close inspector or steal focus
    const outside = screen.getByLabelText("Champ extérieur");
    outside.focus();
    fireEvent.keyDown(outside, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Configurer l’étape" })).toBeVisible();
    expect(outside).toHaveFocus();

    // AUI-2880: Step ID > 128 chars rejected
    const idInput = screen.getByLabelText("Identifiant de l’étape");
    expect(idInput).toHaveAttribute("maxlength", "128");
    fireEvent.change(idInput, { target: { value: "a".repeat(129) } });
    fireEvent.keyDown(idInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent(/128 caractères/);

    // AUI-2881: Duplicate step ID rejected without mutating references
    fireEvent.change(idInput, { target: { value: "beta" } });
    fireEvent.keyDown(idInput, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent(/utilise déjà l’identifiant « beta »/);
    expect(latestSource).toContain("/results/alpha/outputs");

    // AUI-0898: Clearing timeout_seconds does not immediately write 0
    const timeoutInput = screen.getByLabelText("Délai maximal en secondes");
    await user.clear(timeoutInput);
    expect(timeoutInput).toHaveValue(null);
    const parsedLatest = JSON.parse(latestSource) as {
      body: { steps: Array<{ timeout_seconds: number }> };
    };
    expect(parsedLatest.body.steps[0]?.timeout_seconds).toBe(60);

    // AUI-0899 & AUI-3076: Delete confirmation opens, closing inspector clears it so reopening does not resurrect it
    await user.click(screen.getByRole("button", { name: "Supprimer l’étape" }));
    expect(screen.getByTestId("visual-workflow-confirm-remove")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Fermer la configuration", hidden: true }));
    await user.click(screen.getByRole("button", { name: /Alpha · Étape agent/ }));
    expect(screen.queryByTestId("visual-workflow-confirm-remove")).toBeNull();
  });

  it("AUI-0895, AUI-0896, AUI-0897: role selector paginates, distinguishes namespaces, and offers retry on SearchRoles error", async () => {
    const user = userEvent.setup();
    let failRoles = true;
    const bus = new FixtureTransport({
      queries: {
        SearchRoles: ({ payload }) => {
          if (failRoles) throw new Error("Service indisponible");
          if (payload.opaque_cursor === "page-2") {
            return queryResp({
              items: [
                {
                  id: "role.special",
                  version: 1,
                  status: "published",
                  namespace: "equipe-b",
                  scope_kind: "project",
                  version_id: uuid(602),
                },
              ],
              next_cursor: null,
            });
          }
          return queryResp({
            items: [
              {
                id: "role.commun",
                version: 1,
                status: "published",
                namespace: "global",
                scope_kind: "global",
                version_id: uuid(600),
              },
              {
                id: "role.commun",
                version: 1,
                status: "published",
                namespace: "projet-a",
                scope_kind: "project",
                version_id: uuid(601),
              },
            ],
            next_cursor: "page-2",
          });
        },
      },
    });
    const source = JSON.stringify({
      schema_version: "unleash.workflow.v1.2",
      body: {
        id: "tache",
        kind: "task",
        binding: "",
        task_type: "execute_skill",
        scope_key: "workspace",
        inputs: {},
        timeout_seconds: 60,
        max_attempts: 1,
      },
    });
    render(
      <VisualWorkflowEditor
        source={source}
        onSourceChange={vi.fn()}
        transport={bus}
        projectId={PROJECT_A}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Tache · Étape agent/ }));
    // AUI-0897: Error alert + retry button (distinct from empty catalog)
    expect(await screen.findByText(/Impossible de charger la liste des rôles/)).toBeVisible();
    failRoles = false;
    await user.click(screen.getByRole("button", { name: "Relire les rôles" }));

    // AUI-0895 & AUI-0896: Pagination button present & distinct namespace labels
    const nextPageBtn = await screen.findByRole("button", { name: "Page suivante · rôles" });
    const roleCombo = screen.getByRole("combobox", { name: "Rôle de l’étape" });
    await user.click(roleCombo);
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("option", { name: /Global · global/ })).toBeVisible();
    expect(screen.getByRole("option", { name: /Projet · projet-a/ })).toBeVisible();
    await user.keyboard("{Escape}");

    await user.click(nextPageBtn);
    await waitFor(() => {
      expect(
        bus.queries("SearchRoles").some((q) => q.request.payload.opaque_cursor === "page-2"),
      ).toBe(true);
    });
  });
});

describe("M309 Shard 04 — PublishedWorkflowGraph & WorkflowRoleContract (AUI-0892, AUI-0893, AUI-0900, AUI-0901, AUI-0902)", () => {
  it("AUI-0893: temporary GetWorkflowValidation and GetWorkflowDraft errors show Réessayer instead of jumping to export", async () => {
    const user = userEvent.setup();
    let failDraft = true;
    const bus = new FixtureTransport({
      queries: {
        GetWorkflowVersion: () =>
          queryResp({
            workflow_version_id: VERSION_1,
            content_hash: DIGEST_1,
            validation_report_id: uuid(701),
            visibility: "published",
          }),
        GetWorkflowValidation: () =>
          queryResp({
            validation_report_id: uuid(701),
            normalized_digest: DIGEST_1,
            draft_id: uuid(702),
            draft_revision: 1,
            draft_digest: DIGEST_1,
            status: "valid",
            project_id: PROJECT_A,
          }),
        GetWorkflowDraft: () => {
          if (failDraft) throw new Error("Panne transitoire");
          return queryResp({
            draft_id: uuid(702),
            revision: 1,
            text_hash: DIGEST_1,
            project_id: PROJECT_A,
            text: JSON.stringify({
              workflow_id: "wf.demo",
              version: 1,
              body: { kind: "task", task_type: "execute_skill", id: "etape.ok" },
            }),
          });
        },
      },
    });

    render(<PublishedWorkflowGraph transport={bus} projectId={PROJECT_A} versionId={VERSION_1} />);

    const retryBtn = await screen.findByRole("button", { name: "Réessayer" });
    expect(screen.queryByRole("button", { name: /Créer un export local/ })).toBeNull();
    failDraft = false;
    await user.click(retryBtn);
    expect(await screen.findByRole("button", { name: /Etape ok · Étape agent/ })).toBeVisible();
  });

  it("AUI-0892: incomplete completed export receipt offers receipt verification and follow-up export", async () => {
    const user = userEvent.setup();
    const bus = new FixtureTransport({
      queries: {
        GetWorkflowVersion: () =>
          queryResp({
            workflow_version_id: VERSION_1,
            content_hash: DIGEST_1,
            validation_report_id: null,
            visibility: "published",
          }),
        GetCommandReceipt: () =>
          queryResp({
            receipt: { state: "completed", result_ref: null },
          }),
      },
      commands: {
        ExportBundle: (cmd) =>
          receipt(cmd.command_id, cmd.aggregate_id, "completed", { result_ref: null }),
      },
    });

    render(<PublishedWorkflowGraph transport={bus} projectId={PROJECT_A} versionId={VERSION_1} />);

    await user.click(
      await screen.findByRole("button", { name: "Créer un export local et afficher les étapes" }),
    );
    const verifyBtn = await screen.findByRole("button", { name: "Vérifier le reçu existant" });
    await user.click(verifyBtn);
    expect(await screen.findByRole("button", { name: "Demander un nouvel export" })).toBeVisible();
  });

  it("AUI-0900, AUI-0901, AUI-0902: WorkflowRoleContract names export explicitly, respects read-only, retries export read without re-exporting, and paginates SearchSkills", async () => {
    const user = userEvent.setup();
    const roleVersionId = uuid(801);
    const skillVersionId = uuid(802);
    const exportId = uuid(803);
    const roleDoc = {
      schema_version: "unleash.role.v1",
      id: "role.analyste",
      version: 1,
      entry_skill: {
        id: "skill.bilan",
        version: 2,
        scope: { kind: "project", owner_id: PROJECT_A },
      },
    };
    const roleBundleJson = JSON.stringify({
      schema_version: 1,
      kind: "bundle_export",
      export_id: exportId,
      secrets_redacted: true,
      target_ref: { kind: "role_version", id: roleVersionId, digest: DIGEST_1 },
      artifact: {
        kind: "role",
        registry_version_id: `role:project:${PROJECT_A}:role.analyste@1`,
        content_hash: DIGEST_1,
        document: roleDoc,
      },
    });
    const roleBytes = new TextEncoder().encode(roleBundleJson);
    const digestBuf = await globalThis.crypto.subtle.digest("SHA-256", roleBytes);
    const exportDigest = `sha256:${Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    const exportRef = `export:${exportId}:${exportDigest}`;

    let failArtifactOnce = true;
    const bus = new FixtureTransport({
      queries: {
        GetRoleVersion: () =>
          queryResp({
            entry_kind: "role",
            id: "role.analyste",
            version: 1,
            scope_kind: "project",
            namespace: PROJECT_A,
            version_id: roleVersionId,
            content_hash: DIGEST_1,
            model_policy: { policy_ref: { id: "pol.std", version: 1 } },
          }),
        ReadArtifact: () => {
          if (failArtifactOnce) {
            failArtifactOnce = false;
            throw Object.assign(new Error("Lecture temporairement indisponible"), {
              code: "ServiceUnavailable",
            });
          }
          return queryResp({
            project_id: PROJECT_A,
            artifact_ref: {
              kind: "artifact_export",
              export_id: exportId,
              digest: exportDigest,
              media_type: "application/json",
              size_bytes: roleBytes.length,
            },
            offset_bytes: 0,
            next_offset_bytes: null,
            data_base64: btoa(String.fromCharCode(...roleBytes)),
          });
        },
        SearchSkills: ({ payload }) => {
          if (payload.opaque_cursor === "skills-p2") {
            return queryResp({
              items: [
                {
                  id: "skill.bilan",
                  version: 2,
                  namespace: PROJECT_A,
                  version_id: skillVersionId,
                },
              ],
              next_cursor: null,
            });
          }
          return queryResp({ items: [], next_cursor: "skills-p2" });
        },
        GetSkillVersion: () =>
          queryResp({
            entry_kind: "skill",
            id: "skill.bilan",
            version: 2,
            scope_kind: "project",
            namespace: PROJECT_A,
            version_id: skillVersionId,
            content_hash: SCOPE_1,
          }),
      },
      commands: {
        ExportBundle: (cmd) =>
          receipt(cmd.command_id, exportId, "completed", { result_ref: exportRef }),
      },
    });

    // AUI-0900: Read-only session disables export with clear notice
    const { rerender } = render(
      <RuntimeContext.Provider value={makeRuntime(true)}>
        <WorkflowRoleContract
          transport={bus}
          projectId={PROJECT_A}
          id="role.analyste"
          version={1}
        />
      </RuntimeContext.Provider>,
    );
    expect(
      await screen.findByText(/nécessite un export local, indisponible en session lecture seule/i),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Exporter/ })).toBeNull();

    // Operator session: explicit export button label
    rerender(
      <RuntimeContext.Provider value={makeRuntime(false)}>
        <WorkflowRoleContract
          transport={bus}
          projectId={PROJECT_A}
          id="role.analyste"
          version={1}
        />
      </RuntimeContext.Provider>,
    );
    const exportBtn = await screen.findByRole("button", {
      name: "Exporter et afficher la compétence du rôle",
    });
    await user.click(exportBtn);

    // AUI-0901: Failed ReadArtifact offers "Relire l’export" without re-submitting ExportBundle
    const retryReadBtn = await screen.findByRole("button", { name: "Relire l’export" });
    expect(bus.commands("ExportBundle")).toHaveLength(1);
    await user.click(retryReadBtn);
    expect(bus.commands("ExportBundle")).toHaveLength(1);

    // AUI-0902: Skill found on page 2 via next_cursor
    expect(
      await screen.findByRole("button", { name: "Exporter et afficher les entrées et sorties" }),
    ).toBeVisible();
    expect(
      bus.queries("SearchSkills").some((q) => q.request.payload.opaque_cursor === "skills-p2"),
    ).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
  });
});
