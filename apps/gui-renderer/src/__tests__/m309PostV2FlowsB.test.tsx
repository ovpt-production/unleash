// SPDX-License-Identifier: Apache-2.0

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncedSkillsCatalog } from "../ipc/enterpriseCatalog";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { ChatSpace } from "../spaces/ChatSpace";
import {
  SkillDraftEditor,
  clearStudioDraftHandoff,
  saveStudioDraftHandoff,
} from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import { WorkflowDraftsSection, type LocalDraftSnapshot } from "../spaces/WorkflowDraftsSection";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import chatCssRaw from "../spaces/chat/chat.css?raw";
import { DisplaySettings } from "../spaces/settings/DisplaySettings";
import { FixtureTransport } from "../test/fixtureTransport";
import * as markdownExport from "../utils/markdownExport";

const PROJECT_A = "10000000-0000-4000-8000-000000005201";
const DRAFT_A = "20000000-0000-4000-8000-000000005201";
const DRAFT_B = "20000000-0000-4000-8000-000000005202";
const CONV_A = "30000000-0000-4000-8000-000000005201";
const CONV_B = "30000000-0000-4000-8000-000000005202";
const RUN_OLD_1 = "40000000-0000-4000-8000-000000005201";
const RUN_STALE_2 = "40000000-0000-4000-8000-000000005202";
const RUN_FRESH_1 = "40000000-0000-4000-8000-000000005203";
const RUN_FRESH_2 = "40000000-0000-4000-8000-000000005204";
const SKILL_V3_ID = "50000000-0000-4000-8000-000000005203";
const SKILL_V4_ID = "50000000-0000-4000-8000-000000005204";
const STREAM_ID = "80000000-0000-4000-8000-000000005201";
const EPOCH = 1_767_221_280_000;

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: STREAM_ID,
    watermark: { stream_id: STREAM_ID, sequence: 1 },
    result,
  };
}

function okReceipt(
  input: GuiCommandInput,
  revision = 1,
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: input.command_id,
    command_id: input.command_id,
    aggregate_id: input.aggregate_id,
    new_revision: revision,
    state: "completed",
    result_ref: resultRef,
    event_cursor: { stream_id: STREAM_ID, sequence: revision },
    accepted_at: "2026-12-28T00:45:00Z",
    operation_id: null,
  };
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolveFn: (value: T) => void = () => {
    throw new Error("Deferred resolve not initialized");
  };
  let rejectFn: (reason?: unknown) => void = () => {
    throw new Error("Deferred reject not initialized");
  };
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeSimpleWorkflowJson(name = "Workflow test", workflowId = "wf.test"): string {
  return JSON.stringify(
    {
      schema_version: "unleash.workflow.v1.2",
      workflow_id: workflowId,
      version: 1,
      name,
      description: "Workflow de test déterministe.",
      model_policy: "forbidden",
      bindings: {},
      budget: {
        max_duration_seconds: 60,
        max_step_activations: 2,
        max_llm_calls: 0,
        max_output_tokens: 0,
        max_cost_microusd: 0,
        max_agent_executions: 0,
        max_concurrent_action_executions: 0,
      },
      body: {
        id: "root",
        kind: "fail",
        code: "DONE",
        message: "ok",
      },
      completion: {
        success_when: { op: "exists", path: "/results/root/status" },
      },
    },
    null,
    2,
  );
}

function makeLocalRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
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

function makeEnterpriseRuntime(): RuntimeContextValue {
  const workspace: PersistentWorkspaceStatus = {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Atelier Confine",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 64 * 1024 * 1024,
    skills_dir: "/workspace/skills",
  };
  const session: WebAuthStatus = {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "aiguard:alice",
    display_name: "Alice",
    read_only: false,
    csrf_token: "csrf-postv2",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: workspace,
    aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
  };
  return makeLocalRuntime({
    runtimeMode: "web",
    remoteSession: session,
    persistentWorkspace: workspace,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: true,
  });
}

function createDynamicMatchMedia(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Map<string, Set<() => void>>();

  const evaluate = (query: string): boolean => {
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch?.[1]) return width <= Number(maxMatch[1]);
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (minMatch?.[1]) return width >= Number(minMatch[1]);
    return false;
  };

  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return evaluate(query);
    },
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: (_event: string, cb: () => void) => {
      const set = listeners.get(query) ?? new Set<() => void>();
      set.add(cb);
      listeners.set(query, set);
    },
    removeEventListener: (_event: string, cb: () => void) => {
      listeners.get(query)?.delete(cb);
    },
    dispatchEvent: vi.fn(),
  }));

  return {
    setWidth(nextWidth: number) {
      width = nextWidth;
      for (const callbacks of listeners.values()) {
        for (const cb of callbacks) cb();
      }
    },
  };
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
  clearStudioDraftHandoff();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme-preference");
  document.documentElement.removeAttribute("data-ui-scale");
  document.documentElement.removeAttribute("data-shortcut-mode");
  document.cookie = "ovpt_theme=; Max-Age=0; Path=/";
  createDynamicMatchMedia(1280);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.cookie = "ovpt_theme=; Max-Age=0; Path=/";
});

describe("M309 Post-v2 Flows B — SkillDraftEditor (AUI-5212)", () => {
  it("AUI-5212 : préserve la saisie en cours pendant GetSkillDraft sur transfert initialement intact et sur transfert déjà modifié", async () => {
    const user = userEvent.setup();

    // Cas 1 : transfert valide initialement intact (hasUnsavedChanges: false)
    saveStudioDraftHandoff({
      draftId: DRAFT_A,
      projectId: PROJECT_A,
      name: "skill.intact",
      content: "## Consignes serveur",
      revision: 2,
      validatedRevision: 2,
      savedName: "skill.intact",
      savedContent: "## Consignes serveur",
      hasUnsavedChanges: false,
      registryEntryId: "skill.intact",
    });

    const onDirtyIntact = vi.fn();
    const transportIntact = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_A,
          entry_id: "skill.intact",
          content: "## Consignes serveur",
          revision: 3,
          validation_report_id: "val-3",
        }),
      },
    });
    transportIntact.hold("GetSkillDraft");

    const view1 = render(
      <SkillDraftEditor
        draftId={DRAFT_A}
        transport={transportIntact}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_A,
          skillId: "skill.intact",
          revision: 2,
          status: "validated",
          nonce: 1,
        }}
        onDirtyChange={onDirtyIntact}
        onChange={vi.fn()}
      />,
    );

    const textarea1 = screen.getByLabelText<HTMLTextAreaElement>("Consignes");
    expect(textarea1.value).toBe("## Consignes serveur");
    await user.type(textarea1, " + saisie en vol");
    expect(textarea1.value).toBe("## Consignes serveur + saisie en vol");

    await act(() => transportIntact.release("GetSkillDraft"));

    // La saisie en cours n'est pas écrasée, la révision serveur est mise à jour et dirty reste vrai.
    await waitFor(() => {
      expect(screen.getByText(/Reprise du brouillon \(révision 3\)/i)).toBeVisible();
    });
    expect(textarea1.value).toBe("## Consignes serveur + saisie en vol");
    expect(screen.getByRole("button", { name: "Vérifier le brouillon" })).toBeDisabled();
    expect(onDirtyIntact).toHaveBeenLastCalledWith(true);
    view1.unmount();

    // Cas 2 : transfert déjà modifié (hasUnsavedChanges: true) et encore enrichi pendant GetSkillDraft
    saveStudioDraftHandoff({
      draftId: DRAFT_B,
      projectId: PROJECT_A,
      name: "skill.modifie",
      content: "## Brouillon avant départ",
      revision: 2,
      validatedRevision: null,
      savedName: "skill.modifie",
      savedContent: "## Ancienne version serveur",
      hasUnsavedChanges: true,
      registryEntryId: "skill.modifie",
    });

    const onDirtyModified = vi.fn();
    const transportModified = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({ items: [], next_cursor: null }),
        GetSkillDraft: okQuery({
          draft_id: DRAFT_B,
          entry_id: "skill.modifie",
          content: "## Version serveur actualisée",
          revision: 4,
          validation_report_id: null,
        }),
      },
    });
    transportModified.hold("GetSkillDraft");

    render(
      <SkillDraftEditor
        draftId={DRAFT_B}
        transport={transportModified}
        projectId={PROJECT_A}
        resumedDraft={{
          id: DRAFT_B,
          skillId: "skill.modifie",
          revision: 2,
          status: "draft",
          nonce: 2,
        }}
        onDirtyChange={onDirtyModified}
        onChange={vi.fn()}
      />,
    );

    const textarea2 = screen.getByLabelText<HTMLTextAreaElement>("Consignes");
    expect(textarea2.value).toBe("## Brouillon avant départ");
    await user.type(textarea2, " + retouche pendant attente");

    await act(() => transportModified.release("GetSkillDraft"));

    await waitFor(() => {
      expect(screen.getByText(/Reprise du brouillon \(révision 4\)/i)).toBeVisible();
    });
    expect(textarea2.value).toBe("## Brouillon avant départ + retouche pendant attente");
    expect(onDirtyModified).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole("button", { name: "Vérifier le brouillon" })).toBeDisabled();

    // Le rétablissement explicite revient bien à la référence serveur actualisée.
    await user.click(screen.getByTestId("skill-draft-revert-server"));
    expect(textarea2.value).toBe("## Version serveur actualisée");
  });
});

describe("M309 Post-v2 Flows B — StudioSpace (AUI-0822, AUI-4890 & /skills vide)", () => {
  it("AUI-0822 : conserve la compétence v3 sélectionnée quand v4 revient seule après effacement du filtre, mais bloque si v3 change de statut", async () => {
    const user = userEvent.setup();
    let catalogPhase: "v3" | "v4_only" | "v3_revoked" = "v3";

    const transport = new FixtureTransport({
      queries: {
        SearchSkills: ({ payload }) => {
          if (payload.query === "vide") {
            return okQuery({ items: [], next_cursor: null });
          }
          if (catalogPhase === "v4_only") {
            return okQuery({
              items: [
                {
                  skill_id: "skill.cible",
                  version_id: SKILL_V4_ID,
                  version: 4,
                  revision: 4,
                  scope_kind: "global",
                  namespace: "global",
                  status: "published",
                },
              ],
              next_cursor: null,
            });
          }
          if (catalogPhase === "v3_revoked") {
            return okQuery({
              items: [
                {
                  skill_id: "skill.cible",
                  version_id: SKILL_V3_ID,
                  version: 3,
                  revision: 4,
                  scope_kind: "global",
                  namespace: "global",
                  status: "revoked",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                skill_id: "skill.cible",
                version_id: SKILL_V3_ID,
                version: 3,
                revision: 3,
                scope_kind: "global",
                namespace: "global",
                status: "published",
              },
            ],
            next_cursor: null,
          });
        },
        SearchRoles: okQuery({ items: [], next_cursor: null }),
      },
      commands: {
        CreateRoleDraft: (input) => okReceipt(input, 1),
      },
    });

    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("skill.cible", { selector: "strong" });

    // Sélectionner v3
    await user.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
    const roleSkill = screen.getByRole("combobox", { name: "Compétence associée" });
    await user.click(roleSkill);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "skill.cible" }));
    expect(screen.getByTestId("role-selected-skill-summary")).toHaveTextContent(
      /v3, Tous les projets/,
    );

    // Filtrer -> page vide, puis défiltrer alors que la page 1 ne retourne plus que v4
    catalogPhase = "v4_only";
    const searchInput = screen.getByRole("combobox", {
      name: "Rechercher une compétence ou un rôle",
    });
    await user.type(searchInput, "vide");
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Aucune compétence correspondante.")).toBeVisible();

    await user.click(screen.getByTestId("studio-clear-skills-filter"));
    await waitFor(() => {
      expect(screen.getByText(/Version 4 ·/)).toBeVisible();
    });

    // v3 doit rester intacte (aucune substitution silencieuse par v4)
    expect(screen.getByTestId("role-selected-skill-summary")).toHaveTextContent(
      /v3, Tous les projets/,
    );
    await user.click(screen.getByRole("button", { name: "Créer le brouillon de rôle" }));
    await waitFor(() => {
      expect(transport.commands("CreateRoleDraft")).toHaveLength(1);
    });
    const payload = transport.commands("CreateRoleDraft")[0]?.request.payload as Record<
      string,
      unknown
    >;
    expect(payload.skills).toEqual(["skill:global:global:skill.cible@3"]);
    const doc = JSON.parse(String(payload.content)) as {
      entry_skill: { id: string; version: number };
    };
    expect(doc.entry_skill.version).toBe(3);

    // Si v3 elle-même revient révoquée, exactMatch détecte le changement de statut et bloque
    catalogPhase = "v3_revoked";
    await user.click(screen.getByRole("button", { name: "Actualiser le registre" }));
    expect(await screen.findByTestId("role-skill-ineligible-notice")).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer le brouillon de rôle" })).toBeDisabled();
  });

  it("AUI-4890 : en portée globale ET projet, un choix vide n’introduit jamais skill.default ni aucune compétence implicite", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: ({ project_id }) =>
          okQuery({
            items: [
              {
                skill_id: project_id ? "skill.projet" : "skill.globale",
                version_id: SKILL_V3_ID,
                version: 1,
                revision: 1,
                scope_kind: project_id ? "project" : "global",
                namespace: project_id ?? "global",
                status: "published",
              },
            ],
            next_cursor: null,
          }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
      },
      commands: {
        CreateRoleDraft: (input) => okReceipt(input, 1),
      },
    });

    // 1) Portée globale (projectId = null)
    const globalView = render(<StudioSpace transport={transport} projectId={null} />);
    await screen.findByText("skill.globale", { selector: "strong" });
    await user.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
    const globalCreateBtn = screen.getByRole("button", { name: "Créer le brouillon de rôle" });
    expect(globalCreateBtn).toBeDisabled();
    expect(screen.getByTestId("role-skill-required-notice")).toBeVisible();
    expect(transport.commands("CreateRoleDraft")).toHaveLength(0);

    // Sélectionner puis vider -> redevient désactivé
    const globalCombo = screen.getByRole("combobox", { name: "Compétence associée" });
    await user.click(globalCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "skill.globale" }));
    expect(globalCreateBtn).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Effacer Compétence associée" }));
    expect(globalCreateBtn).toBeDisabled();
    expect(transport.commands("CreateRoleDraft")).toHaveLength(0);

    // Resélectionner et créer en global : jamais skill.default
    await user.click(globalCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "skill.globale" }));
    await user.click(globalCreateBtn);
    await waitFor(() => {
      expect(transport.commands("CreateRoleDraft")).toHaveLength(1);
    });
    const globalPayload = transport.commands("CreateRoleDraft")[0]?.request.payload as Record<
      string,
      unknown
    >;
    expect(globalPayload.scope_kind).toBe("global");
    expect(globalPayload.skills).toEqual(["skill:global:global:skill.globale@1"]);
    expect(String(globalPayload.content)).not.toContain("skill.default");
    globalView.unmount();

    // 2) Portée projet (projectId = PROJECT_A)
    render(<StudioSpace transport={transport} projectId={PROJECT_A} />);
    await screen.findByText("skill.projet", { selector: "strong" });
    await user.click(screen.getByText("Nouveau rôle", { selector: "summary" }));
    const projectCreateBtn = screen.getByRole("button", { name: "Créer le brouillon de rôle" });
    expect(projectCreateBtn).toBeDisabled();
    expect(screen.getByTestId("role-skill-required-notice")).toBeVisible();
    expect(transport.commands("CreateRoleDraft")).toHaveLength(1);

    const projectCombo = screen.getByRole("combobox", { name: "Compétence associée" });
    await user.click(projectCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "skill.projet" }));
    await user.click(projectCreateBtn);
    await waitFor(() => {
      expect(transport.commands("CreateRoleDraft")).toHaveLength(2);
    });
    const projectPayload = transport.commands("CreateRoleDraft")[1]?.request.payload as Record<
      string,
      unknown
    >;
    expect(projectPayload.scope_kind).toBe("project");
    expect(projectPayload.skills).toEqual([`skill:project:${PROJECT_A}:skill.projet@1`]);
    expect(String(projectPayload.content)).not.toContain("skill.default");
  });

  it("Vérification /skills vide vs peuplé : aucune pastille verte ni champ de recherche superflu sur source=empty", async () => {
    const emptyCatalog: SyncedSkillsCatalog = {
      skills: [],
      count: 0,
      source: "empty",
      enterprise_managed: true,
      aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    };
    const populatedCatalog: SyncedSkillsCatalog = {
      skills: [
        {
          id: "skill.ops",
          name: "Diagnostic Ops",
          description: "Vérifie l’état des services.",
          version: "1.0.0",
          triggers: ["ops"],
          markdown: "# Ops",
          source: "aifm_live",
        },
      ],
      count: 1,
      source: "aifm_live",
      synced_at: "2026-12-28T00:00:00Z",
      enterprise_managed: true,
      aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    };

    const transport = new FixtureTransport({ queries: {} });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(emptyCatalog), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );

    const emptyView = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("aifm-skills-empty")).toBeVisible();
    const emptyBadge = screen.getByTestId("aifm-skills-sync-badge");
    expect(emptyBadge).not.toHaveClass("badge-success");
    expect(emptyBadge).toHaveTextContent(/Aucune compétence synchronisée/i);
    expect(screen.queryByLabelText("Rechercher une compétence")).toBeNull();
    emptyView.unmount();

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(populatedCatalog), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText("Diagnostic Ops")).toBeVisible();
    expect(screen.getByTestId("aifm-skills-sync-badge")).toHaveClass("badge-success");
    expect(screen.getByLabelText("Rechercher une compétence")).toBeVisible();
  });
});

describe("M309 Post-v2 Flows B — WorkflowDraftsSection & WorkflowsSpace (AUI-5214, AUI-5215, AUI-5216)", () => {
  it("AUI-5214 : écarte réponses et erreurs obsolètes de Charger plus d’exécutions dans les deux ordres de résolution face à Actualiser workflows", async () => {
    const user = userEvent.setup();

    // Ordre 1 : Actualiser workflows résout AVANT la vieille page 2
    let page1Calls = 0;
    const stalePage2Order1 = createDeferred<QueryResponse>();
    const freshPage1Order1 = createDeferred<QueryResponse>();
    const requestedCursorsOrder1: (string | undefined)[] = [];

    const transport1 = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListRuns: ({ payload }) => {
          const cursor =
            typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          requestedCursorsOrder1.push(cursor);
          if (cursor === "cur-old-2") {
            return stalePage2Order1.promise;
          }
          if (cursor === "cur-fresh-2") {
            return okQuery({
              items: [
                { run_id: RUN_FRESH_2, workflow_id: "wf.fresh2", state: "running", revision: 1 },
              ],
              next_cursor: null,
            });
          }
          page1Calls += 1;
          if (page1Calls === 1) {
            return okQuery({
              items: [{ run_id: RUN_OLD_1, workflow_id: "wf.old1", state: "running", revision: 1 }],
              next_cursor: "cur-old-2",
            });
          }
          return freshPage1Order1.promise;
        },
      },
    });

    const view1 = render(
      <WorkflowDraftsSection
        transport={transport1}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
      />,
    );
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    await user.click(await screen.findByRole("button", { name: "Charger plus d’exécutions" }));

    // Déclencher Actualiser workflows pendant que cur-old-2 est en vol
    await user.click(screen.getByRole("button", { name: "Actualiser workflows" }));

    // Résoudre d'abord la nouvelle page 1, puis la vieille page 2
    await act(async () => {
      freshPage1Order1.resolve(
        okQuery({
          items: [{ run_id: RUN_FRESH_1, workflow_id: "wf.fresh1", state: "running", revision: 2 }],
          next_cursor: "cur-fresh-2",
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      stalePage2Order1.resolve(
        okQuery({
          items: [{ run_id: RUN_STALE_2, workflow_id: "wf.stale2", state: "paused", revision: 1 }],
          next_cursor: "cur-stale-3",
        }),
      );
      await Promise.resolve();
    });

    // Vérifier que les lignes obsolètes n'ont pas été fusionnées et que le curseur actif reste cur-fresh-2
    const picker1 = screen.getByRole("combobox", { name: "Exécution à contrôler" });
    await user.click(picker1);
    await user.keyboard("{ArrowDown}");
    const listbox1 = await screen.findByRole("listbox");
    expect(within(listbox1).getByRole("option", { name: /Wf fresh1/i })).toBeVisible();
    expect(within(listbox1).queryByRole("option", { name: /Wf stale2/i })).toBeNull();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Charger plus d’exécutions" }));
    await waitFor(() => {
      expect(requestedCursorsOrder1).toContain("cur-fresh-2");
    });
    expect(requestedCursorsOrder1).not.toContain("cur-stale-3");
    view1.unmount();

    // Ordre 2 : la vieille page 2 échoue (ou répond) AVANT que la nouvelle page 1 ne résolve
    let page1CallsOrder2 = 0;
    const stalePage2Order2 = createDeferred<QueryResponse>();
    const freshPage1Order2 = createDeferred<QueryResponse>();

    const transport2 = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListRuns: ({ payload }) => {
          const cursor =
            typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          if (cursor === "cur-old-2") {
            return stalePage2Order2.promise;
          }
          page1CallsOrder2 += 1;
          if (page1CallsOrder2 === 1) {
            return okQuery({
              items: [{ run_id: RUN_OLD_1, workflow_id: "wf.old1", state: "running", revision: 1 }],
              next_cursor: "cur-old-2",
            });
          }
          return freshPage1Order2.promise;
        },
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport2}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
      />,
    );
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    await user.click(await screen.findByRole("button", { name: "Charger plus d’exécutions" }));
    await user.click(screen.getByRole("button", { name: "Actualiser workflows" }));

    // Rejeter la vieille page 2 alors que la nouvelle page 1 est toujours en vol
    await act(async () => {
      stalePage2Order2.reject(new Error("Erreur obsolète page 2"));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("workflow-drafts-runs-loadmore-error")).toBeNull();

    // Puis résoudre la nouvelle page 1
    await act(async () => {
      freshPage1Order2.resolve(
        okQuery({
          items: [{ run_id: RUN_FRESH_1, workflow_id: "wf.fresh1", state: "running", revision: 2 }],
          next_cursor: null,
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByTestId("workflow-drafts-runs-loadmore-error")).toBeNull();
    const picker2 = screen.getByRole("combobox", { name: "Exécution à contrôler" });
    await user.click(picker2);
    await user.keyboard("{ArrowDown}");
    const listbox2 = await screen.findByRole("listbox");
    expect(within(listbox2).getByRole("option", { name: /Wf fresh1/i })).toBeVisible();
    expect(within(listbox2).queryByRole("option", { name: /Wf old1/i })).toBeNull();
  });

  it("AUI-5215 : affiche une alerte et une relance si downloadJsonFile échoue puis un retour de lancement en cas de succès dans les 5 dialogues de remplacement", async () => {
    const user = userEvent.setup();
    let downloadShouldSucceed = false;
    const downloadSpy = vi
      .spyOn(markdownExport, "downloadJsonFile")
      .mockImplementation(() => downloadShouldSucceed);

    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListRuns: okQuery({ items: [], next_cursor: null }),
        GetWorkflowDraft: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_A,
          revision: 2,
          text: makeSimpleWorkflowJson("Brouillon serveur", "wf.server"),
        }),
      },
      commands: {
        CreateWorkflowDraft: (input) => okReceipt(input, 1),
        SaveWorkflowDraft: () => {
          throw Object.assign(new Error("Conflit de révision"), { code: "RevisionConflict" });
        },
      },
    });

    const dirtySnapshot: LocalDraftSnapshot = {
      draftId: DRAFT_A,
      draftRevision: 1,
      draftSource: makeSimpleWorkflowJson("Brouillon modifié", "wf.local"),
      workflowId: "wf.local",
      expectedPrevVersion: 0,
      dirty: true,
      stage: "graph",
      intent: "",
      intentSource: null,
      intentEditedFromChat: false,
    };

    const verifyDialogBackupFeedback = async (testId: string) => {
      downloadShouldSucceed = false;
      const dialog = await screen.findByTestId(testId);
      expect(within(dialog).queryByTestId("workflow-backup-download-error")).toBeNull();
      expect(within(dialog).queryByTestId("workflow-backup-download-started")).toBeNull();

      await user.click(within(dialog).getByRole("button", { name: "Conserver une copie (.json)" }));
      const errAlert = await within(dialog).findByTestId("workflow-backup-download-error");
      expect(errAlert).toHaveAttribute("role", "alert");

      downloadShouldSucceed = true;
      await user.click(
        within(errAlert).getByRole("button", { name: "Réessayer la sauvegarde (.json)" }),
      );
      expect(within(dialog).queryByTestId("workflow-backup-download-error")).toBeNull();
      const startedNote = await within(dialog).findByTestId("workflow-backup-download-started");
      expect(startedNote).toHaveAttribute("role", "status");

      await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
      await waitFor(() => {
        expect(screen.queryByTestId(testId)).toBeNull();
      });
    };

    const { rerender } = render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        initialSnapshot={dirtySnapshot}
        onNavigateRuns={vi.fn()}
      />,
    );

    // 1) Dialogue preset replace
    await user.click(screen.getByText("Charger un autre modèle prêt à l’emploi (4 paliers)"));
    const presetLoadBtn = screen.getByTestId("tier-preset-load-tier-1-debutant");
    await waitFor(() => {
      expect(presetLoadBtn).toBeEnabled();
    });
    await user.click(presetLoadBtn);
    await verifyDialogBackupFeedback("workflow-preset-replace-confirm");

    // 2) Dialogue reset draft
    await user.click(screen.getByRole("button", { name: "Nouveau brouillon" }));
    await verifyDialogBackupFeedback("workflow-reset-draft-confirm");

    // 3) Dialogue import JSON replace
    await user.click(screen.getByTestId("workflow-import-json-toggle"));
    fireEvent.change(screen.getByTestId("workflow-import-textarea"), {
      target: { value: makeSimpleWorkflowJson("Importé", "wf.imported") },
    });
    await user.click(screen.getByTestId("workflow-import-submit"));
    await verifyDialogBackupFeedback("workflow-import-replace-confirm");

    // 4) Dialogue createdDraft replace (création externe alors que le brouillon courant est modifié)
    rerender(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        initialSnapshot={dirtySnapshot}
        createdDraft={{
          id: DRAFT_B,
          source: makeSimpleWorkflowJson("Externe", "wf.external"),
          nonce: 101,
        }}
        onNavigateRuns={vi.fn()}
      />,
    );
    await verifyDialogBackupFeedback("workflow-drafts-created-replace-confirm");

    // 5) Dialogue switch draft (retour vers un autre brouillon en conflit alors que le courant est modifié)
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    await user.click(screen.getByRole("button", { name: "Sauvegarder brouillon" }));
    expect(await screen.findByTestId("workflow-draft-conflict-panel")).toBeVisible();

    // Basculer sur un autre brouillon puis le modifier pour afficher le bandeau de retour au brouillon en conflit
    rerender(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        initialSnapshot={dirtySnapshot}
        createdDraft={{
          id: DRAFT_B,
          source: makeSimpleWorkflowJson("Second brouillon", "wf.second"),
          nonce: 102,
          forceReplace: true,
        }}
        onNavigateRuns={vi.fn()}
      />,
    );
    const titleInput = await screen.findByLabelText("Titre du workflow");
    await user.type(titleInput, " retouché");
    await user.click(
      await screen.findByRole("button", { name: "Revenir au brouillon en conflit" }),
    );
    await verifyDialogBackupFeedback("workflow-switch-draft-confirm");

    expect(downloadSpy).toHaveBeenCalledTimes(10);
  });

  it("AUI-5216 : préserve le témoin de retouche manuelle d’une intention du chat après aller-retour d’onglet et sur restauration explicite, puis l’efface sur choix d’exemple", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListRuns: okQuery({ items: [], next_cursor: null }),
      },
    });

    const view = render(
      <ProjectContext.Provider
        value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowsSpace
          transport={transport}
          initialIntent="Rapprocher les écritures mensuelles"
          intentRequest={1}
          sourceRef="msg-chat-42"
        />
      </ProjectContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.queryByText(/Choisissez un projet/i)).toBeNull();
    });
    expect(await screen.findByText("Intention issue d’une réponse assistant")).toBeVisible();
    const intentField = screen.getByLabelText("Que voulez-vous automatiser ?");
    await user.type(intentField, " et exporter un bilan");
    expect(
      screen.getByText("Intention issue d’une réponse assistant (modifiée localement)"),
    ).toBeVisible();

    // Aller dans Exécutions puis revenir sur Brouillons & Validation
    await user.click(screen.getByRole("button", { name: "Exécutions" }));
    await user.click(screen.getByRole("button", { name: "Brouillons & Validation" }));
    expect(
      await screen.findByText("Intention issue d’une réponse assistant (modifiée localement)"),
    ).toBeVisible();

    // AUI-1181 : choisir un exemple et confirmer retire la provenance et la mention de retouche
    await user.click(screen.getByRole("button", { name: "Classer des factures par date" }));
    const confirmModal = await screen.findByTestId("workflow-intent-replace-confirm");
    await user.click(
      within(confirmModal).getByRole("button", { name: "Remplacer par cet exemple" }),
    );
    expect(screen.queryByText(/Intention issue d’une réponse assistant/i)).toBeNull();
    view.unmount();

    // Restauration explicite via restoredSnapshot
    const restored: LocalDraftSnapshot = {
      draftId: DRAFT_A,
      draftRevision: 0,
      draftSource: makeSimpleWorkflowJson(),
      workflowId: "wf.sample",
      expectedPrevVersion: 0,
      dirty: false,
      stage: "goal",
      intent: "Intention restaurée manuellement",
      intentSource: "msg-chat-99",
      intentEditedFromChat: true,
    };
    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        restoredSnapshot={{ snapshot: restored, nonce: 7 }}
        onNavigateRuns={vi.fn()}
      />,
    );
    expect(
      await screen.findByText("Intention issue d’une réponse assistant (modifiée localement)"),
    ).toBeVisible();
  });
});

describe("M309 Post-v2 Flows B — ChatSpace & ChatHistory (AUI-5218 & AUI-5217)", () => {
  it("AUI-5218 : le volet mobile transfère le focus, confine Tab/Shift+Tab, applique inert/aria-hidden à l’arrière-plan et restaure le focus sur tous les chemins de fermeture", async () => {
    const user = userEvent.setup();
    const viewport = createDynamicMatchMedia(390);
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_A,
              project_id: PROJECT_A,
              title: "Fil Mobile Alpha",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            {
              conversation_id: CONV_B,
              project_id: PROJECT_A,
              title: "Fil Mobile Bêta",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: ({ payload }) =>
          okQuery({
            conversation: {
              conversation_id: String(payload.conversation_id),
              project_id: PROJECT_A,
              title: payload.conversation_id === CONV_A ? "Fil Mobile Alpha" : "Fil Mobile Bêta",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            messages: [],
            assistant_turns: [],
            next_cursor: null,
          }),
        ReadSettings: okQuery({ chat_default_profile: null }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    const { container } = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace transport={transport} projectId={PROJECT_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    const toggleBtn = screen.getByRole("button", { name: "Historique" });
    const chatBar = container.querySelector(".chat-bar");
    const chatMain = container.querySelector(".chat-main");
    expect(chatBar).not.toBeNull();
    expect(chatMain).not.toBeNull();

    // 1) Ouverture : focus transféré dans le volet + arrière-plan inert & aria-hidden="true"
    await user.click(toggleBtn);
    const drawer = await screen.findByTestId("chat-history-mobile-drawer");
    const closeBtn = drawer.querySelector<HTMLButtonElement>("button.chat-history-close");
    expect(closeBtn).not.toBeNull();
    expect(document.activeElement).toBe(closeBtn);
    expect(chatBar).toHaveAttribute("inert");
    expect(chatBar).toHaveAttribute("aria-hidden", "true");
    expect(chatMain).toHaveAttribute("inert");
    expect(chatMain).toHaveAttribute("aria-hidden", "true");

    // Confinement Tab / Shift+Tab entre le premier et le dernier contrôle focalisable du volet
    const lastThreadBtn = await within(drawer).findByRole("button", { name: /Fil Mobile Bêta/ });
    const firstNewBtn = within(drawer).getByRole("button", { name: "Nouvelle question" });
    lastThreadBtn.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(firstNewBtn);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastThreadBtn);

    // 2) Fermeture par Échap -> focus restauré sur « Historique » + inert retiré
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
    });
    expect(document.activeElement).toBe(toggleBtn);
    expect(chatBar).not.toHaveAttribute("inert");
    expect(chatBar).not.toHaveAttribute("aria-hidden");
    expect(chatMain).not.toHaveAttribute("inert");
    expect(chatMain).not.toHaveAttribute("aria-hidden");

    // 3) Fermeture par bouton Fermer
    await user.click(toggleBtn);
    const drawer2 = await screen.findByTestId("chat-history-mobile-drawer");
    const closeBtn2 = drawer2.querySelector<HTMLButtonElement>("button.chat-history-close");
    expect(closeBtn2).not.toBeNull();
    if (closeBtn2) await user.click(closeBtn2);
    expect(document.activeElement).toBe(toggleBtn);

    // 4) Fermeture par clic fond (scrim)
    await user.click(toggleBtn);
    const drawer3 = await screen.findByTestId("chat-history-mobile-drawer");
    const scrim = drawer3.querySelector<HTMLButtonElement>(".chat-history-mobile-scrim");
    expect(scrim).not.toBeNull();
    if (scrim) await user.click(scrim);
    expect(document.activeElement).toBe(toggleBtn);

    // 5) Fermeture par sélection d'un fil
    await user.click(toggleBtn);
    const drawer4 = await screen.findByTestId("chat-history-mobile-drawer");
    await user.click(await within(drawer4).findByRole("button", { name: /Fil Mobile Alpha/ }));
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
    });
    expect(document.activeElement).toBe(toggleBtn);

    // 6) Passage en vue large pendant que le volet mobile est ouvert
    await user.click(toggleBtn);
    expect(await screen.findByTestId("chat-history-mobile-drawer")).toBeVisible();
    act(() => {
      viewport.setWidth(1200);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
    });
    expect(document.activeElement).toBe(toggleBtn);
    expect(chatBar).not.toHaveAttribute("inert");
    expect(chatMain).not.toHaveAttribute("inert");

    // Vérification CSS overscroll-behavior: contain
    expect(chatCssRaw).toMatch(
      /\.chat-history-mobile-backdrop\s*\{[^}]*overscroll-behavior:\s*contain;/s,
    );
    expect(chatCssRaw).toMatch(
      /\.chat-history-mobile-sheet\s*\{[^}]*overscroll-behavior:\s*contain;/s,
    );
  });

  it("AUI-5217 : distingue le mode démonstration de l’état hors connexion dans ChatHistory", () => {
    const transport = new FixtureTransport({
      queries: {
        ReadSettings: okQuery({ chat_default_profile: null }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    // Mode démonstration avec service prêt : ne dit pas « hors connexion » ni « dès que connecté »
    const demoView = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace
          transport={transport}
          projectId={PROJECT_A}
          daemonReady={true}
          demoMode={true}
          onConfigureModel={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const demoSearch = screen.getByLabelText("Rechercher une conversation");
    expect(demoSearch).toBeDisabled();
    expect(demoSearch).toHaveAttribute(
      "placeholder",
      "Recherche indisponible en mode démonstration",
    );
    expect(
      screen.getByText("Historique indisponible dans l’aperçu en mode démonstration."),
    ).toBeVisible();
    expect(screen.queryByText(/hors connexion/i)).toBeNull();
    demoView.unmount();

    // Mode réellement hors connexion : conserve l'explication de connexion
    render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace
          transport={transport}
          projectId={PROJECT_A}
          daemonReady={false}
          demoMode={false}
          onConfigureModel={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const offlineSearch = screen.getByLabelText("Rechercher une conversation");
    expect(offlineSearch).toBeDisabled();
    expect(offlineSearch).toHaveAttribute("placeholder", "Recherche indisponible hors connexion");
    expect(
      screen.getByText("L’historique s’ouvre dès que le service local est connecté."),
    ).toBeVisible();
  });
});

describe("M309 Post-v2 Flows B — DisplaySettings (AUI-5219)", () => {
  it("AUI-5219 : l’échec de persistance du thème n’empêche pas la synchronisation storage des autres préférences depuis un autre onglet", async () => {
    const user = userEvent.setup();
    const backingStore = new Map<string, string>();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string, val: string) => {
      if (key.includes("theme") || key.includes("Theme")) {
        throw new Error("QuotaExceeded");
      }
      backingStore.set(key, val);
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(
      (key: string) => backingStore.get(key) ?? null,
    );

    render(<DisplaySettings />);

    // 1) Le thème échoue à persister -> reste appliqué en mémoire avec avertissement
    const themeSelect = screen.getByLabelText("Thème de l'interface");
    const scaleSelect = screen.getByLabelText("Taille du texte de l'interface");
    const shortcutSelect = screen.getByLabelText("Raccourcis clavier des espaces");

    await user.selectOptions(themeSelect, "dark");
    expect(themeSelect).toHaveValue("dark");
    expect(screen.getByTestId("display-storage-warning")).toHaveTextContent(/thème/i);

    // 2) Un autre onglet met à jour la taille du texte et les raccourcis dans localStorage
    backingStore.set("unleash.gui.uiScale", "150");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "unleash.gui.uiScale",
          newValue: "150",
        }),
      );
    });
    expect(scaleSelect).toHaveValue("150");
    expect(document.documentElement.getAttribute("data-ui-scale")).toBe("150");

    backingStore.set("unleash.gui.shortcutMode", "disabled");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "unleash.gui.shortcutMode",
          newValue: "disabled",
        }),
      );
    });
    expect(shortcutSelect).toHaveValue("disabled");
    expect(document.documentElement.getAttribute("data-shortcut-mode")).toBe("disabled");

    // Même sur événement storage générique (key=null), le thème en mémoire et son avertissement persistent
    backingStore.set("unleash.gui.uiScale", "200");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(scaleSelect).toHaveValue("200");
    expect(themeSelect).toHaveValue("dark");
    expect(screen.getByTestId("display-storage-warning")).toBeVisible();
    expect(screen.getByTestId("display-storage-warning")).toHaveTextContent(/thème/i);
  });
});
