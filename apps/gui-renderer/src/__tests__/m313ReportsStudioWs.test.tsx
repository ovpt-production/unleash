// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationTargetContext, type NavigationTarget } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, GuiQueryInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { OverviewProjectControls } from "../spaces/OverviewProjectControls";
import { ReportComparison } from "../spaces/ReportComparison";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import type { useProjectDirectory } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000001";
const PROJ_A = "00000000-0000-4000-8000-000000000101";
const DRAFT_A = "00000000-0000-4000-8000-000000000301";
const REPORT_1 = "00000000-0000-4000-8000-000000000401";
const REPORT_2 = "00000000-0000-4000-8000-000000000402";
const EVAL_FAIL = "00000000-0000-4000-8000-000000000501";
const EVAL_PASS = "00000000-0000-4000-8000-000000000502";
const ACC_1 = "00000000-0000-4000-8000-000000000601";
const ACC_2 = "00000000-0000-4000-8000-000000000602";
const GOAL_1 = "00000000-0000-4000-8000-000000000701";
const GOAL_2 = "00000000-0000-4000-8000-000000000702";
const OID_A = "1111111111111111111111111111111111111111";
const OID_B = "2222222222222222222222222222222222222222";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000099",
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(
  input: GuiCommandInput,
  newRevision = 1,
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-0000000000aa",
    command_id: input.command_id,
    accepted_at: "2026-12-29T18:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: newRevision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: STREAM_ID, sequence: 11 },
    result_ref: resultRef,
  };
}

function makePersistentWorkspace(
  overrides?: Partial<PersistentWorkspaceStatus>,
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-0042-0042-004200420042",
    tenant_id: "22223333-4444-5555-6666-777788889999",
    label: "Espace persistant",
    workspace_dir: "/workspace/work",
    storage_used_bytes: 15 * 1024 * 1024,
    storage_limit_mib: 512,
    return_url: "https://aifm.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    data_workspace_id: "dw-1",
    data_workspace_slug: "direction-a",
    data_workspace_label: "Direction A",
    allow_public_workspace_read: false,
    ...overrides,
  };
}

function makeAuthStatus(overrides?: Partial<WebAuthStatus>): WebAuthStatus {
  return {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "user1-entrepriseA",
    display_name: "User 1 Entreprise A",
    csrf_token: "csrf-test-token",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    k8s_managed_workspace: true,
    enterprise_policy_locked: true,
    workspace_dir: "/workspace/work",
    storage_used_bytes: 15 * 1024 * 1024,
    storage_limit_mib: 512,
    capabilities: { secret_write_only: true, remote_oauth: false },
    ...overrides,
  };
}

function makeRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openProviderSettings: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("M313 Phase 1 Jalon 2 — Reports / Studio / Workspaces / Knowledge / Connectors / ProjectControls", () => {
  it("R2-V1-AUI-0788: KnowledgeSpace pagine ListConnectorAccounts via next_cursor et rend accessibles les comptes connecteurs au-delà de la page 1", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Projet Connaissance",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        SearchKnowledge: okQuery({
          entries: [],
          freshness_status: "fresh",
          coverage_status: "complete",
          next_cursor: null,
        }),
        ListConnectorAccounts: (input: GuiQueryInput) => {
          const cursor = input.payload.opaque_cursor;
          if (!cursor) {
            return okQuery({
              accounts: [
                {
                  account_id: ACC_1,
                  provider: "google_drive",
                  status: "active",
                  tenant_or_workspace_id: "Drive Page 1",
                },
              ],
              next_cursor: "acc-page-2",
            });
          }
          return okQuery({
            accounts: [
              {
                account_id: ACC_2,
                provider: "notion",
                status: "active",
                tenant_or_workspace_id: "Notion Page 2",
              },
            ],
            next_cursor: null,
          });
        },
        BrowseResources: (input: GuiQueryInput) => {
          if (input.payload.connector_account_id === ACC_2) {
            return okQuery({
              resources: [
                {
                  resource_id: "res-page2",
                  title: "Guide Architecture Page 2",
                  provider_kind: "notion",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            resources: [
              {
                resource_id: "res-page1",
                title: "Spec Page 1",
                provider_kind: "google_drive",
              },
            ],
            next_cursor: null,
          });
        },
      },
    });

    render(
      <ProjectContext.Provider
        value={{
          projectId: PROJ_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: vi.fn(),
        }}
      >
        <KnowledgeSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    const summary = await screen.findByText("Documents connectés");
    await user.click(summary);

    // Les deux pages de ListConnectorAccounts doivent avoir été chargées.
    await waitFor(() => {
      const accountQueries = transport.queries("ListConnectorAccounts");
      expect(accountQueries.length).toBeGreaterThanOrEqual(2);
      expect(accountQueries.some((q) => q.request.payload.opaque_cursor === "acc-page-2")).toBe(
        true,
      );
    });

    const accountCombo = await screen.findByRole("combobox", { name: "Compte connecteur" });
    await user.click(accountCombo);
    await user.keyboard("{ArrowDown}");
    const page2Option = await screen.findByRole("option", { name: /Notion Page 2/i });
    await user.click(page2Option);

    expect(await screen.findByText("Guide Architecture Page 2")).toBeVisible();
  });

  it("R2-V1-AUI-1093: WorkspacesSpace refuse d’afficher le diff racine pour un worktree externe hors racine même sans copie gérée active", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [
              {
                repo_id: "repo-atlas",
                root_path: "/repos/atlas",
                default_branch: "main",
              },
            ],
          },
        ]),
        ListWorkspaces: okQuery({
          workspaces: [
            {
              workspace_id: "ws-main",
              root_path: "/repos/atlas",
              repo_id: "repo-atlas",
              worktree_id: null,
              kind: "git_worktree",
              status: "active",
            },
          ],
          next_cursor: null,
        }),
        ListWorktrees: okQuery({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [
            {
              path: "/repos/atlas",
              worktree_id: null,
              branch_ref: "refs/heads/main",
              head_oid: { format: "sha1", hex: OID_A },
              dirty: "clean",
              ownership: "external",
            },
            {
              path: "/repos/atlas-feature-ext",
              worktree_id: null,
              branch_ref: "refs/heads/feature/ext",
              head_oid: { format: "sha1", hex: OID_B },
              dirty: "dirty",
              ownership: "external",
            },
          ],
        }),
        GetWorkspaceDiff: okQuery({
          base_ref: "HEAD",
          target_ref: "WORKTREE",
          entries: [
            {
              path: "README.md",
              change_kind: "modified",
              hunks: ["@@ -1 +1 @@", "-root", "+root-modified"],
            },
          ],
          lines: ["diff --git a/README.md b/README.md", "-root", "+root-modified"],
          truncated: false,
        }),
      },
    });

    render(
      <ProjectContext.Provider
        value={{
          projectId: PROJ_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: vi.fn(),
        }}
      >
        <WorkspacesSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    const worktreeCombo = await screen.findByRole("combobox", { name: "Copie de travail" });
    await waitFor(() => {
      expect(transport.queries("GetWorkspaceDiff").length).toBe(1);
    });
    transport.clearCalls();

    await user.click(worktreeCombo);
    await user.keyboard("{ArrowDown}");
    const extOption = await screen.findByRole("option", { name: /feature\/ext/i });
    await user.click(extOption);

    // Aucun appel ambigu GetWorkspaceDiff({ repo_id }) sur la racine du dépôt pour la copie externe /repos/atlas-feature-ext.
    expect(await screen.findByText(/Cible non résoluble/i)).toBeVisible();
    expect(
      screen.getByText(/comparaison directe de la copie externe « \/repos\/atlas-feature-ext »/i),
    ).toBeVisible();
    expect(transport.queries("GetWorkspaceDiff")).toHaveLength(0);
  });

  it("R2-VIS-B-020: ReportsSpace, StudioSpace et WorkspacesSpace offrent des états vides guidés avec CTAs, largeur Studio alignée et zéro tautologie", async () => {
    // 1. ReportsSpace état vide guidé + CTA "Lancer une mission pour générer un rapport"
    const reportsTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        ListReports: okQuery({ reports: [], next_cursor: null }),
      },
    });
    const r1 = render(
      <ProjectContext.Provider
        value={{
          projectId: PROJ_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: vi.fn(),
        }}
      >
        <ReportsSpace transport={reportsTransport} />
      </ProjectContext.Provider>,
    );
    expect(await screen.findByText("Aucun rapport pour ce projet.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Lancer une mission pour générer un rapport/i }),
    ).toBeVisible();
    r1.unmount();

    // 2. StudioSpace (AIFM géré) : CTA "Ouvrir l’Atelier Compétences AIFM ↗" dérivé de return_url + règle CSS largeur alignée
    const pw = makePersistentWorkspace({ return_url: "https://aifm.qa.k8s.home.arpa/workspaces" });
    const studioRuntime = makeRuntime({
      remoteSession: makeAuthStatus({ persistent_workspace: pw, aifm_skills_url: null }),
      persistentWorkspace: pw,
      allowLocalApiKeys: false,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            skills: [],
            count: 0,
            source: "empty",
            enterprise_managed: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const studioTransport = new FixtureTransport({ queries: {} });
    const r2 = render(
      <RuntimeContext.Provider value={studioRuntime}>
        <StudioSpace transport={studioTransport} />
      </RuntimeContext.Provider>,
    );
    const aifmLinks = await screen.findAllByRole("link", {
      name: /Ouvrir l’Atelier Compétences AIFM/i,
    });
    expect(aifmLinks.length).toBeGreaterThanOrEqual(1);
    expect(aifmLinks[0]?.getAttribute("href")).toBe("https://aifm.qa.k8s.home.arpa/skills");
    const catalogCss = readFileSync(
      resolve(__dirname, "../spaces/catalogPresentation.css"),
      "utf8",
    );
    expect(catalogCss).toMatch(/\.studio-page[\s\S]*width:\s*100%/);
    r2.unmount();

    // 3. WorkspacesSpace : titre "Dossier de travail", zéro tautologie "Espace « Espace persistant »",
    // "profondeur 16" uniquement en attribut title, CTAs "Importer des fichiers" et "Cloner un dépôt Git"
    const wsTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        ListWorkspaces: okQuery({ workspaces: [], next_cursor: null }),
      },
    });
    render(
      <RuntimeContext.Provider value={studioRuntime}>
        <ProjectContext.Provider
          value={{
            projectId: PROJ_A,
            setProjectId: vi.fn(),
            workspace: null,
            setWorkspace: vi.fn(),
          }}
        >
          <WorkspacesSpace transport={wsTransport} />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByRole("heading", { name: "Dossier de travail" })).toBeVisible();
    expect(screen.queryByText(/Espace « Espace persistant »/i)).toBeNull();
    expect(screen.queryByText(/profondeur 16/i)).toBeNull();
    const caption = screen.getByTestId("persistent-workspace-storage-caption");
    expect(caption.getAttribute("title")).toMatch(/profondeur.*16/i);
    expect(screen.getByRole("button", { name: /Importer des fichiers/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /Cloner un dépôt Git/i })).toBeVisible();
  });

  it("R2-V1-AUI-0817: StudioSpace maintient les boutons Page précédente et Première page visibles lorsque SearchSkills ou SearchRoles échoue sur une page paginée", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        SearchSkills: (input: GuiQueryInput) => {
          if (input.payload.opaque_cursor === "skills-p2") {
            return Promise.reject(new Error("Curseur de compétences expiré"));
          }
          return okQuery({
            items: [
              {
                skill_id: "skill.page1",
                version_id: "00000000-0000-4000-8000-000000000811",
                version: 1,
                revision: 1,
                namespace: PROJ_A,
                scope_kind: "project",
                status: "published",
              },
            ],
            next_cursor: "skills-p2",
          });
        },
        SearchRoles: (input: GuiQueryInput) => {
          if (input.payload.opaque_cursor === "roles-p2") {
            return Promise.reject(new Error("Curseur de rôles expiré"));
          }
          return okQuery({
            items: [
              {
                role_id: "role.page1",
                version_id: "00000000-0000-4000-8000-000000000821",
                version: 1,
                revision: 1,
                namespace: PROJ_A,
                scope_kind: "project",
                status: "published",
              },
            ],
            next_cursor: "roles-p2",
          });
        },
      },
    });

    render(
      <ProjectContext.Provider
        value={{
          projectId: PROJ_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: vi.fn(),
        }}
      >
        <StudioSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    const skillsNav = await screen.findByLabelText("Pagination des compétences");
    await user.click(within(skillsNav).getByRole("button", { name: "Page suivante" }));

    const skillsRecovery = await screen.findByTestId("studio-skills-error-pagination");
    expect(within(skillsRecovery).getByRole("button", { name: "Page précédente" })).toBeVisible();
    expect(within(skillsRecovery).getByRole("button", { name: "Première page" })).toBeVisible();

    await user.click(within(skillsRecovery).getByRole("button", { name: "Première page" }));
    expect(await screen.findByText("skill.page1")).toBeVisible();

    const rolesNav = await screen.findByLabelText("Pagination des rôles");
    await user.click(within(rolesNav).getByRole("button", { name: "Page suivante" }));

    const rolesRecovery = await screen.findByTestId("studio-roles-error-pagination");
    expect(within(rolesRecovery).getByRole("button", { name: "Page précédente" })).toBeVisible();
    expect(within(rolesRecovery).getByRole("button", { name: "Première page" })).toBeVisible();
  });

  it("R2-V1-AUI-0927: ReportsSpace affiche le nom métier name et la date updated_at_ms de SearchAutomations en priorité dans le sélecteur de réparation", async () => {
    const user = userEvent.setup();
    const updatedMs = Date.UTC(2026, 11, 20, 14, 30, 0);
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        ListReports: okQuery({
          reports: [
            {
              report_id: REPORT_1,
              title: "Rapport Mensuel",
              scope: "project",
              status: "completed",
              revision: 1,
              captured_at_ms: updatedMs,
            },
          ],
          next_cursor: null,
        }),
        GetReportSnapshot: okQuery({
          report_id: REPORT_1,
          title: "Rapport Mensuel",
          scope: "project",
          status: "completed",
          captured_at_ms: updatedMs,
          sections: [],
          rows: [],
        }),
        SearchAutomations: okQuery({
          items: [
            {
              automation_id: "auto.erp.reconcile.opaque-id",
              name: "Réconciliation factures ERP",
              version: 3,
              status: "published",
              mode: "replay_only",
              updated_at_ms: updatedMs,
            },
          ],
          next_cursor: null,
        }),
        GetAutomationVersion: okQuery({
          automation_version_id: "00000000-0000-4000-8000-000000000999",
        }),
      },
    });

    render(
      <ProjectContext.Provider
        value={{
          projectId: PROJ_A,
          setProjectId: vi.fn(),
          workspace: null,
          setWorkspace: vi.fn(),
        }}
      >
        <ReportsSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    const repairSummary = await screen.findByText("Réparation d’automatisation");
    await user.click(repairSummary);

    const repairCombo = await screen.findByRole("combobox", { name: "Automatisation à réparer" });
    await user.click(repairCombo);
    await user.keyboard("{ArrowDown}");

    const option = await screen.findByRole("option", { name: /Réconciliation factures ERP/i });
    expect(option).toBeVisible();
    // La date formatée à partir d'updated_at_ms doit apparaître dans l'option et le nom métier prime sur l'identifiant opaque.
    expect(option).toHaveTextContent(/20\/12/);
    expect(option).toHaveTextContent(/^Réconciliation factures ERP/);
  });

  it("R2-V1-AUI-1073: ReportComparison conserve compareReport et compareCursor dans l’URL et résout un second rapport absent de la première page", async () => {
    window.history.replaceState(null, "", `/?compareReport=${REPORT_2}&compareCursor=cmp-page-2`);

    const transport = new FixtureTransport({
      queries: {
        CompareReports: okQuery({
          entries: [
            {
              key: "outcome",
              summary: "outcome (modified)",
              left_verdict: "ok",
              right_verdict: "degraded",
            },
          ],
          missing_sections: [],
          truncated: false,
          next_cursor: null,
        }),
        GetReportSnapshot: okQuery({
          report_id: REPORT_2,
          title: "Rapport Page 2",
          scope: "project",
          status: "completed",
          captured_at_ms: Date.UTC(2026, 11, 15, 10, 0, 0),
          sections: [],
          rows: [],
        }),
      },
    });

    // `reports` ne contient que REPORT_1 (REPORT_2 est sur une page non encore chargée).
    render(
      <ReportComparison
        transport={transport}
        reports={[
          {
            reportId: REPORT_1,
            title: "Rapport Page 1",
            scope: "project",
            status: "completed",
            revision: 1,
            capturedAt: Date.UTC(2026, 11, 20, 10, 0, 0),
            format: "markdown",
            verdict: "ok",
            costSummary: null,
          },
        ]}
        reportId={REPORT_1}
        projectId={PROJ_A}
        projectName="Atlas"
        leftSnapshot={null}
        attempt={0}
      />,
    );

    await waitFor(() => {
      const compareCalls = transport.queries("CompareReports");
      expect(compareCalls.length).toBeGreaterThanOrEqual(1);
      expect(compareCalls[0]?.request.payload).toMatchObject({
        left_report_id: REPORT_1,
        right_report_id: REPORT_2,
        opaque_cursor: "cmp-page-2",
      });
    });

    const params = new URLSearchParams(window.location.search);
    expect(params.get("compareReport")).toBe(REPORT_2);
    expect(params.get("compareCursor")).toBe("cmp-page-2");
    expect(await screen.findByText(/1 section modifiée/i)).toBeVisible();
  });

  it("R2-V1-AUI-0816: SkillDraftEditor vérifie le verdict métier du rapport de validation avant d’activer Publier la compétence", async () => {
    const user = userEvent.setup();
    let validateCalls = 0;
    const transport = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        GetEvaluationReport: (input: GuiQueryInput) => {
          if (input.payload.evaluation_report_id === EVAL_FAIL) {
            return okQuery({
              evaluation_report_id: EVAL_FAIL,
              subject_kind: "skill_draft",
              subject_id: DRAFT_A,
              required_checks: "structural, contract",
              judge_policy: "deterministic_validator",
              result: "failed",
              content_hash: "sha256:fail",
              created_at_ms: Date.UTC(2026, 11, 20),
            });
          }
          return okQuery({
            evaluation_report_id: EVAL_PASS,
            subject_kind: "skill_draft",
            subject_id: DRAFT_A,
            required_checks: "structural, contract",
            judge_policy: "deterministic_validator",
            result: "passed",
            content_hash: "sha256:pass",
            created_at_ms: Date.UTC(2026, 11, 20),
          });
        },
      },
      commands: {
        CreateSkillDraft: (input) => okReceipt(input, 1),
        ValidateSkill: (input) => {
          validateCalls += 1;
          return okReceipt(
            input,
            1,
            validateCalls === 1
              ? `evaluation-report:${EVAL_FAIL}`
              : `evaluation-report:${EVAL_PASS}`,
          );
        },
      },
    });

    render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transport}
        projectId={PROJ_A}
        onChange={vi.fn()}
      />,
    );

    await user.click(screen.getByText("Nouvelle compétence"));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));
    await screen.findByTestId("skill-draft-editor-btn-verifier-le-brouillon");

    // 1er ValidateSkill : receipt.state === "completed", MAIS rapport d'évaluation "failed".
    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));
    expect(await screen.findByTestId("skill-validation-failed-alert")).toBeVisible();
    expect(screen.getByTestId("skill-draft-editor-btn-publier-la-competence")).toBeDisabled();

    // 2e ValidateSkill : rapport d'évaluation "passed" -> publication autorisée.
    await user.click(screen.getByTestId("skill-draft-editor-btn-verifier-le-brouillon"));
    await waitFor(() => {
      expect(screen.getByTestId("skill-draft-editor-btn-publier-la-competence")).toBeEnabled();
    });
  });

  it("R2-V1-AUI-0914: ConnectorsSpace renomme l’action RefreshResource sans ressource sélectionnée en « Actualiser le premier document admissible »", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "",
            weight: 1,
            revision: 1,
            repositories: [],
          },
        ]),
        ListConnectorAccounts: okQuery({
          accounts: [
            {
              account_id: ACC_1,
              provider: "google_drive",
              status: "active",
              client_profile: "desktop",
              revision: 1,
              tenant_or_workspace_id: "Drive Equipe",
            },
          ],
          next_cursor: null,
        }),
        GetSecretReferenceStatus: okQuery([]),
        ListAssignments: okQuery({ assignments: [], next_cursor: null }),
        BrowseResources: okQuery({ resources: [], next_cursor: null }),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJ_A} projectName="Atlas" />);

    expect(
      await screen.findByRole("button", { name: "Actualiser le premier document admissible" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Synchroniser les documents" })).toBeNull();
  });

  it("R2-V1-AUI-0798: OverviewProjectControls permet de paginer les objectifs au-delà de la page 1 directement dans le détail de projet", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGoals: (input: GuiQueryInput) => {
          if (input.payload.opaque_cursor === "goals-p2") {
            return okQuery({
              items: [
                {
                  goal_id: GOAL_2,
                  project_id: PROJ_A,
                  title: "Objectif Page 2",
                  completion_policy: "human",
                  state: "active",
                  definition_ref: "goal:p2",
                  revision: 1,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                goal_id: GOAL_1,
                project_id: PROJ_A,
                title: "Objectif Page 1",
                completion_policy: "human",
                state: "active",
                definition_ref: "goal:p1",
                revision: 1,
              },
            ],
            next_cursor: "goals-p2",
          });
        },
      },
    });

    const projectsDir = {
      isGlobal: false,
      projects: [
        {
          id: PROJ_A,
          name: "Atlas",
          description: "Projet principal",
          weight: 2,
          revision: 1,
          primaryRootPath: null,
          sources: [],
          repositories: [],
        },
      ],
      selectedProjectId: PROJ_A,
      selectedProject: {
        id: PROJ_A,
        name: "Atlas",
        description: "Projet principal",
        weight: 2,
        revision: 1,
        primaryRootPath: null,
        sources: [],
        repositories: [],
      },
      setSelectedProjectId: vi.fn(),
      selectedWorkspaceId: null,
      selectedWorkspaceRepoId: null,
      selectedWorktreeId: null,
      projectsRead: { state: "ready", data: [] },
    } as unknown as ReturnType<typeof useProjectDirectory>;

    // requestedKind est null (pas de NavigationTarget "goal") : vue détail projet standard.
    render(
      <OverviewProjectControls
        transport={transport}
        projectsDir={projectsDir}
        effectiveAttempt={0}
        isLoaded
        focusRequest={null}
        refresh={vi.fn()}
        onMutation={undefined}
      />,
    );

    const openBtn = await screen.findByRole("button", {
      name: /Modifier le projet ou l’objectif/i,
    });
    await user.click(openBtn);

    const loadMoreBtn = await screen.findByTestId("project-detail-load-more-goals");
    expect(loadMoreBtn).toBeVisible();
    await user.click(loadMoreBtn);

    const goalCombo = screen.getByRole("combobox", { name: "Objectif sélectionné" });
    await user.click(goalCombo);
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("option", { name: "Objectif Page 2" })).toBeVisible();
  });

  it("R2-V1-AUI-0804: OverviewProjectControls sauvegarde les brouillons locaux du mandat d’objectif lors d’un changement par cible de navigation externe", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGoals: okQuery({
          items: [
            {
              goal_id: GOAL_1,
              project_id: PROJ_A,
              title: "Objectif Alpha",
              completion_policy: "human",
              state: "active",
              definition_ref: "goal:alpha-orig",
              revision: 1,
            },
            {
              goal_id: GOAL_2,
              project_id: PROJ_A,
              title: "Objectif Beta",
              completion_policy: "mechanical",
              state: "active",
              definition_ref: "goal:beta-orig",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
      },
    });

    const projectsDir = {
      isGlobal: false,
      projects: [
        {
          id: PROJ_A,
          name: "Atlas",
          description: "",
          weight: 1,
          revision: 1,
          primaryRootPath: null,
          sources: [],
          repositories: [],
        },
      ],
      selectedProjectId: PROJ_A,
      selectedProject: {
        id: PROJ_A,
        name: "Atlas",
        description: "",
        weight: 1,
        revision: 1,
        primaryRootPath: null,
        sources: [],
        repositories: [],
      },
      setSelectedProjectId: vi.fn(),
      selectedWorkspaceId: null,
      selectedWorkspaceRepoId: null,
      selectedWorktreeId: null,
      projectsRead: { state: "ready", data: [] },
    } as unknown as ReturnType<typeof useProjectDirectory>;

    const initialTarget: NavigationTarget = {
      kind: "goal",
      id: GOAL_1,
      projectId: PROJ_A,
      nonce: 1,
    };

    const { rerender } = render(
      <NavigationTargetContext.Provider value={initialTarget}>
        <OverviewProjectControls
          transport={transport}
          projectsDir={projectsDir}
          effectiveAttempt={0}
          isLoaded
          focusRequest={null}
          refresh={vi.fn()}
          onMutation={undefined}
        />
      </NavigationTargetContext.Provider>,
    );

    const openBtn = await screen.findByRole("button", {
      name: /Modifier le projet ou l’objectif/i,
    });
    await user.click(openBtn);

    // Ouvrir la référence technique et modifier à la fois la référence et la politique sur GOAL_1.
    await user.click(screen.getByText("Référence technique de l’objectif"));
    const defInput = screen.getByLabelText<HTMLInputElement>(
      "Référence de définition de l’objectif",
    );
    await user.clear(defInput);
    await user.type(defInput, "goal:alpha-modifie-localement");
    const policySelect = screen.getByLabelText<HTMLSelectElement>("Politique de clôture");
    await user.selectOptions(policySelect, "owner_agent");

    // Changement d'objectif via cible de navigation externe vers GOAL_2.
    rerender(
      <NavigationTargetContext.Provider
        value={{ kind: "goal", id: GOAL_2, projectId: PROJ_A, nonce: 2 }}
      >
        <OverviewProjectControls
          transport={transport}
          projectsDir={projectsDir}
          effectiveAttempt={0}
          isLoaded
          focusRequest={null}
          refresh={vi.fn()}
          onMutation={undefined}
        />
      </NavigationTargetContext.Provider>,
    );

    await waitFor(() => {
      expect(policySelect.value).toBe("mechanical");
    });

    // Retour sur GOAL_1 via cible externe : les modifications locales doivent être restaurées.
    rerender(
      <NavigationTargetContext.Provider
        value={{ kind: "goal", id: GOAL_1, projectId: PROJ_A, nonce: 3 }}
      >
        <OverviewProjectControls
          transport={transport}
          projectsDir={projectsDir}
          effectiveAttempt={0}
          isLoaded
          focusRequest={null}
          refresh={vi.fn()}
          onMutation={undefined}
        />
      </NavigationTargetContext.Provider>,
    );

    await waitFor(() => {
      expect(defInput.value).toBe("goal:alpha-modifie-localement");
      expect(policySelect.value).toBe("owner_agent");
    });
  });
});
