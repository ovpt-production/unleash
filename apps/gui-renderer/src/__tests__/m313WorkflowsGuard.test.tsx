// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import { ProjectContext } from "../ipc/projectContext";
import type { CommandReceipt, GuiCommandInput, GuiQueryInput, QueryResponse } from "../ipc/types";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000001";
const PROJ_A = "00000000-0000-4000-8000-000000000101";
const PROJ_B = "00000000-0000-4000-8000-000000000102";
const RUN_1 = "00000000-0000-4000-8000-000000000201";
const RUN_2 = "00000000-0000-4000-8000-000000000202";
const MISSION_1 = "00000000-0000-4000-8000-000000000301";
const ACTION_1 = "00000000-0000-4000-8000-000000000401";
const AUTH_GEN = "00000000-0000-4000-8000-000000000900";
const DIGEST_1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const SCOPE_1 = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000099",
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(req: GuiCommandInput, rev = 2): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000801",
    command_id: req.command_id,
    accepted_at: "2026-12-29T12:00:00Z",
    aggregate_id: req.aggregate_id,
    new_revision: rev,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: STREAM_ID, sequence: 11 },
    result_ref: null,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});

describe("M313 Phase 1 — WorkflowsSpace / WorkflowRunPanel / GuardSettings", () => {
  it("R2-V1-AUI-0751: WorkflowRunPanel conserve le verrou de contrôle outcome_unknown après bascule d’exécution A -> B -> A", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListRuns: ({ project_id }) =>
          okQuery({
            project_id,
            coverage: { status: "complete" },
            items: [
              { run_id: RUN_1, workflow_version_id: "wf.alpha", state: "running" },
              { run_id: RUN_2, workflow_version_id: "wf.beta", state: "running" },
            ],
            next_cursor: null,
          }),
        ListWorkflows: okQuery({ items: [] }),
        GetWorkflowVersion: okQuery({}),
        GetRun: ({ project_id, payload }) =>
          okQuery({
            project_id,
            run_id: payload.run_id,
            state: "running",
            purpose: "operational",
            revision: 3,
            mission_id: MISSION_1,
            workflow_version_id: payload.run_id === RUN_1 ? "wf.alpha" : "wf.beta",
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          }),
      },
      commands: {
        PauseRun: () =>
          Promise.reject(
            Object.assign(new Error("Perte de réponse PauseRun"), {
              code: "OutcomeUnknown",
              retry_class: "after_reconciliation",
            }),
          ),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={transport} />
      </ProjectContext.Provider>,
    );

    // Ouvrir RUN_1 et déclencher PauseRun -> OutcomeUnknown verrouille les commandes
    await user.click(
      await screen.findByRole("button", { name: new RegExp(`Ouvrir .*${RUN_1.slice(-8)}`) }),
    );
    const pauseBtn1 = await screen.findByRole("button", { name: "Mettre en pause" });
    await user.click(pauseBtn1);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();
    });

    // Basculer sur RUN_2 : ses propres commandes restent disponibles
    await user.click(
      screen.getByRole("button", { name: new RegExp(`Ouvrir .*${RUN_2.slice(-8)}`) }),
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeEnabled();
    });

    // Revenir sur RUN_1 : le verrou outcome_unknown DOIT toujours être actif !
    await user.click(
      screen.getByRole("button", { name: new RegExp(`Ouvrir .*${RUN_1.slice(-8)}`) }),
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Annuler l’exécution" })).toBeDisabled();
    });
  });

  it("R2-V1-AUI-0941: WorkflowsSpace vérifie workflowId/expectedPrevVersion dans le snapshot local et protège popstate par confirmation sur brouillon modifié", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/workflows/drafts");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({ items: [{ project_id: PROJ_A, name: "Atlas", revision: 1 }] }),
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({
          project_id: PROJ_A,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
        SearchRoles: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
        SearchEvents: okQuery({ items: [] }),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowsSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("tier-preset-load-tier-1-debutant")).toBeEnabled();
    });
    await user.click(screen.getByTestId("tier-preset-load-tier-1-debutant"));
    const titleField = await screen.findByLabelText("Titre du workflow");
    fireEvent.change(titleField, { target: { value: "Brouillon protégé popstate" } });

    // Modifier aussi workflowId et expectedPrevVersion dans l'éditeur avancé
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    const wfIdInput = await screen.findByRole("combobox", {
      name: "Identifiant workflow à publier",
    });
    await user.clear(wfIdInput);
    await user.type(wfIdInput, "wf.custom-id");
    const prevVerInput = await screen.findByLabelText(/Version précédente attendue/i);
    fireEvent.change(prevVerInput, { target: { value: "3" } });

    // Déclencher un Retour navigateur (popstate vers /workflows/timeline) sans perdre le brouillon silencieusement
    window.history.replaceState(null, "", "/workflows/timeline");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    // La boîte de confirmation doit s'ouvrir et l'utilisateur reste sur Brouillons tant qu'il ne confirme pas
    const dialog = await screen.findByTestId("workflow-subview-leave-confirm");
    expect(dialog).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Workflows · Brouillons & Validation", hidden: true }),
    ).toBeVisible();

    // Confirmer le changement d'onglet puis revenir sur Brouillons : workflowId et expectedPrevVersion sont préservés
    await user.click(within(dialog).getByRole("button", { name: /Changer d’onglet/i }));
    expect(await screen.findByRole("heading", { name: "Workflows · Journal" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Brouillons & Validation" }));
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    expect(
      await screen.findByRole("combobox", { name: "Identifiant workflow à publier" }),
    ).toHaveValue("wf.custom-id");
    expect(screen.getByLabelText(/Version précédente attendue/i)).toHaveValue(3);
  });

  it("R2-V1-AUI-0754: WorkflowRunPanel synchronise le projet actif depuis ?runProject pour ouvrir directement un lien partagé inter-projets", async () => {
    window.history.replaceState(null, "", `/workflows/runs?run=${RUN_2}&runProject=${PROJ_B}`);
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha", revision: 1 },
          { project_id: PROJ_B, name: "Projet Beta", revision: 1 },
        ]),
        ListRuns: ({ project_id }) =>
          okQuery({
            project_id,
            coverage: { status: "complete" },
            items:
              project_id === PROJ_B
                ? [{ run_id: RUN_2, workflow_version_id: "wf.beta", state: "running" }]
                : [],
            next_cursor: null,
          }),
        ListWorkflows: okQuery({ items: [] }),
        GetWorkflowVersion: okQuery({}),
        GetRun: ({ project_id, payload }) =>
          okQuery({
            project_id,
            run_id: payload.run_id,
            state: "running",
            purpose: "operational",
            revision: 2,
            mission_id: MISSION_1,
            workflow_version_id: "wf.beta",
            definition_hash: DIGEST_1,
            effective_bundle_hash: SCOPE_1,
            steps: [],
            steps_coverage: { status: "complete", limit: 100 },
          }),
      },
    });

    const setProjectIdSpy = vi.fn();
    function ProjectHarness() {
      const [currentProject, setCurrentProject] = useState<string | null>(PROJ_A);
      return (
        <ProjectContext.Provider
          value={{
            projectId: currentProject,
            setProjectId: (next) => {
              setProjectIdSpy(next);
              setCurrentProject(next);
            },
            workspace: null,
          }}
        >
          <WorkflowRunPanel transport={transport} />
        </ProjectContext.Provider>
      );
    }

    render(<ProjectHarness />);

    await waitFor(() => {
      expect(setProjectIdSpy).toHaveBeenCalledWith(PROJ_B);
    });
    expect(await screen.findByRole("region", { name: "Détail de l’exécution" })).toBeVisible();
    expect(
      transport
        .queries("GetRun")
        .some((q) => q.request.project_id === PROJ_B && q.request.payload.run_id === RUN_2),
    ).toBe(true);
    expect(window.location.search).toContain(`run=${RUN_2}`);
    expect(window.location.search).toContain(`runProject=${PROJ_B}`);
  });

  it("R2-V1-AUI-0940: WorkflowsSpace met à jour simultanément le segment de chemin (/workflows/timeline -> /workflows/runs) et le paramètre d’onglet sans divergence après F5", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/workflows/timeline");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        ListRuns: okQuery({
          project_id: PROJ_A,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
        SearchEvents: okQuery({ items: [] }),
      },
    });

    const { unmount } = render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowsSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    expect(screen.getByRole("heading", { name: "Workflows · Journal" })).toBeVisible();

    // Passer sur l'onglet Exécutions : le chemin DOIT quitter /workflows/timeline -> /workflows/runs
    await user.click(screen.getByRole("button", { name: "Exécutions" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/workflows/runs");
      expect(new URLSearchParams(window.location.search).get("tab")).toBeNull();
    });

    // Simuler un F5 (remontage à la même URL) : la vue doit rester sur Exécutions (jamais revenir sur Journal !)
    unmount();
    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowsSpace transport={transport} />
      </ProjectContext.Provider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Exécutions de workflow" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Workflows · Journal" })).toBeNull();
  });

  it("R2-V1-AUI-0960: GuardSettings reformule un conflit de révision sans présumer « un autre opérateur » quand le backend ne renvoie pas actor_id", async () => {
    const user = userEvent.setup();
    let state: "approval_required" | "approved" = "approval_required";
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready", authority_generation: AUTH_GEN }),
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        ReadPolicySummary: okQuery({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        InspectRecovery: () =>
          okQuery({
            items: [
              {
                action_id: ACTION_1,
                project_id: PROJ_A,
                scope_key: "connector:write",
                state,
                classification: "external_write",
                approval_scope: "slack:post",
                payload_hash: DIGEST_1,
                reason: "Publication externe",
                revision: state === "approved" ? 2 : 1,
                ...(state === "approved" ? { disposition: "approved" } : {}),
              },
            ],
          }),
      },
      commands: {
        ResolveActionApproval: () => {
          state = "approved";
          return Promise.reject(
            Object.assign(new Error("RevisionConflict"), { code: "RevisionConflict" }),
          );
        },
      },
    });

    render(<GuardSettings transport={transport} />);
    await user.click(await screen.findByRole("button", { name: /Examiner/i }));
    await user.type(screen.getByLabelText(/Motif décision approbation/i), "Validation test");
    await user.click(screen.getByRole("button", { name: /^Approuver$/i }));

    const notice = await screen.findByTestId("approval-concurrent-notice");
    expect(notice).toHaveTextContent(/Cette demande a déjà été tranchée \(état\s*:/i);
    expect(notice).not.toHaveTextContent(/autre opérateur/i);
  });

  it("R2-V1-AUI-0968: GuardSettings pagine la recherche de cibles au-delà de la page 1 et accepte les identifiants canoniques non-UUID selon le type de ressource", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready", authority_generation: AUTH_GEN }),
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        ReadPolicySummary: okQuery({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        InspectRecovery: okQuery({ items: [] }),
        ListWorkflows: (req: GuiQueryInput) => {
          if (req.payload.opaque_cursor === "page-2") {
            return okQuery({
              items: [
                {
                  workflow_id: "wf.page2-audit",
                  name: "Audit conformité page 2",
                  status: "published",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                workflow_id: "wf.page1-sync",
                name: "Sync page 1",
                status: "published",
              },
            ],
            next_cursor: "page-2",
          });
        },
      },
      commands: {
        SuspendSubject: (req) => okReceipt(req, 1),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <GuardSettings transport={transport} />
      </ProjectContext.Provider>,
    );

    await user.click(await screen.findByText("Suspension d’un sujet"));
    await user.selectOptions(screen.getByLabelText("Type de sujet à suspendre"), "workflow");

    // La recherche paginée charge aussi la page 2 et conserve l'identifiant canonique non-UUID "wf.page2-audit"
    await waitFor(() => {
      expect(transport.queries("ListWorkflows").length).toBeGreaterThanOrEqual(2);
    });

    const subjectInput = screen.getByLabelText("Identifiant du sujet");
    await user.clear(subjectInput);
    await user.type(subjectInput, "wf.page2-audit");

    // Cible résolue depuis la page 2 et bouton de suspension activé pour un identifiant canonique non-UUID
    expect(await screen.findByTestId("suspend-resolved-target")).toHaveTextContent(
      "Audit conformité page 2",
    );
    const suspendBtn = screen.getByRole("button", { name: /Suspendre le sujet/i });
    expect(suspendBtn).toBeEnabled();
  });
});
