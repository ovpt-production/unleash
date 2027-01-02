// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import {
  WorkflowRunFlowChart,
  type LiveWorkflowStepProgress,
} from "../components/charts/WorkflowRunFlowChart";
import { AiLogicAssistModal } from "../components/ui/AiLogicAssistModal";
import { WorkflowCreationWizard } from "../components/wizards/WorkflowCreationWizard";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { GuidedTemplatePicker } from "../components/workflows/GuidedTemplatePicker";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import { WorkflowRoleContract } from "../components/workflows/WorkflowRoleContract";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import { WorkflowStartChoices } from "../components/workflows/WorkflowStartChoices";
import {
  parseWorkflowSource,
  type WorkflowGraphData,
} from "../components/workflows/workflowGraphModel";
import type { DynamicModelCatalogResponse } from "../ipc/enterpriseCatalog";
import { NavigationTargetContext, type NavigationTarget } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const P1 = "10000000-0000-4000-8000-000000000201";
const DRAFT_A = "20000000-0000-4000-8000-000000000201";
const DRAFT_B = "20000000-0000-4000-8000-000000000202";
const RUN_1 = "30000000-0000-4000-8000-000000000201";
const RUN_2 = "30000000-0000-4000-8000-000000000202";
const VAL_1 = "40000000-0000-4000-8000-000000000201";
const SIM_1 = "50000000-0000-4000-8000-000000000201";
const VER_1 = "60000000-0000-4000-8000-000000000201";
const EVAL_1 = "70000000-0000-4000-8000-000000000201";
const STEP_1 = "80000000-0000-4000-8000-000000000201";
const GEN_1 = "90000000-0000-4000-8000-000000000201";
const DIGEST_1 = `sha256:${"a".repeat(64)}`;

function ok(result: unknown): QueryResponse {
  return { request_id: "m309v2-se", watermark: { stream_id: GEN_1, sequence: 1 }, result };
}

function rpcError(code: string, message: string, extra?: Readonly<Record<string, unknown>>): Error {
  return Object.assign(new Error(message), { code, ...extra });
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

function receipt(
  cmd: GuiCommandInput,
  state: CommandReceipt["state"] = "completed",
  extra?: Partial<CommandReceipt>,
): CommandReceipt {
  return {
    receipt_id: cmd.command_id,
    command_id: cmd.command_id,
    aggregate_id: cmd.aggregate_id,
    accepted_at: "2026-12-27T12:00:00Z",
    new_revision: cmd.expected_revision + 1,
    operation_id: null,
    state,
    event_cursor: { stream_id: GEN_1, sequence: 2 },
    result_ref: null,
    ...extra,
  };
}

function makeProfileRow(opts: {
  readonly id: string;
  readonly version?: number;
  readonly providerKind: string;
  readonly model: string;
  readonly qualification?: string;
  readonly placementClass?: "local_loopback" | "self_hosted_private" | "external_cloud";
  readonly dataLocality?: "local_only" | "approved_remote";
  readonly subjectStatus?: "active" | "revoked" | "suspended";
}) {
  const version = opts.version ?? 1;
  return {
    profile_id: opts.id,
    profile_version: version,
    profile_version_ref: `${opts.id}@${String(version)}`,
    provider_kind: opts.providerKind,
    model: opts.model,
    qualification: opts.qualification ?? "qualified",
    placement_class: opts.placementClass ?? "external_cloud",
    data_locality: opts.dataLocality ?? "approved_remote",
    subject_status: opts.subjectStatus ?? "active",
  };
}

function makeProfileDetail(opts: {
  readonly id: string;
  readonly version?: number;
  readonly providerKind: string;
  readonly qualification: string;
  readonly subjectStatus?: "active" | "revoked" | "suspended";
}) {
  const version = opts.version ?? 1;
  return {
    profile_id: opts.id,
    profile_version: version,
    profile_version_ref: `${opts.id}@${String(version)}`,
    provider_kind: opts.providerKind,
    configuration_receipt_id: `rcpt-${opts.id}`,
    qualification: opts.qualification,
    subject_status: opts.subjectStatus ?? "active",
    observations: [],
    latest_probe_outcome: null,
  };
}

function makeConversationResult(opts: {
  readonly conversationId: string;
  readonly turnState: string;
  readonly turnReason?: string | null;
  readonly profileId: string;
  readonly profileVersion: number;
  readonly modelId: string;
  readonly replyBody?: string | null;
}) {
  const responseMessageId = opts.replyBody ? "msg-assistant-1" : null;
  return {
    conversation: {
      conversation_id: opts.conversationId,
      title: "Diagnostic IA",
      project_id: P1,
      mission_id: null,
      state: "active",
      revision: 1,
      created_at_ms: 1_767_221_280_000,
      updated_at_ms: 1_767_221_281_000,
      last_message_preview: null,
    },
    messages: opts.replyBody
      ? [
          {
            message_id: "msg-assistant-1",
            author: "assistant",
            body: opts.replyBody,
            created_at_ms: 1_767_221_281_000,
            attachments: [],
          },
        ]
      : [],
    assistant_turns: [
      {
        turn_id: "turn-1",
        message_id: "msg-human-1",
        response_message_id: responseMessageId,
        invocation_id: "inv-1",
        attempt_id: null,
        state: opts.turnState,
        reason: opts.turnReason ?? null,
        profile_id: opts.profileId,
        profile_version: opts.profileVersion,
        model_id: opts.modelId,
        data_locality: "local_only",
      },
    ],
    next_cursor: null,
  };
}

function makeRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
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

function makeWebSession(overrides?: Partial<WebAuthStatus>): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: true,
    actor_label: "oidc:op1",
    display_name: "Alice",
    read_only: false,
    csrf_token: "csrf-token",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: {
      secret_write_only: true,
      remote_oauth: true,
    },
    enterprise_policy_locked: true,
    ...overrides,
  };
}

function makePersistentWorkspace(
  overrides?: Partial<PersistentWorkspaceStatus>,
): PersistentWorkspaceStatus {
  return {
    workspace_id: "ws-1",
    tenant_id: "tenant-1",
    label: "Workspace QA",
    return_url: null,
    guardport_mode: "strict",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    ...overrides,
  };
}

function makeLoopWorkflowJson(name = "Workflow boucle", workflowId = "wf.loop"): string {
  return JSON.stringify(
    {
      schema_version: "unleash.workflow.v1.2",
      workflow_id: workflowId,
      version: 1,
      name,
      description: "Workflow avec boucle for_each.",
      model_policy: "forbidden",
      bindings: {},
      budget: {
        max_duration_seconds: 60,
        max_step_activations: 10,
        max_llm_calls: 0,
        max_output_tokens: 0,
        max_cost_microusd: 0,
        max_agent_executions: 0,
        max_concurrent_action_executions: 0,
      },
      body: {
        id: "root",
        kind: "for_each",
        items: { source: "path", path: "/input/items" },
        item_var: "item",
        body: { id: "step_fail", kind: "fail", code: "DONE", message: "fin" },
      },
      completion: {
        success_when: { op: "exists", path: "/results/root/status" },
      },
    },
    null,
    2,
  );
}

function makeSimpleWorkflowJson(name = "Workflow simple", workflowId = "wf.simple"): string {
  return JSON.stringify(
    {
      schema_version: "unleash.workflow.v1.2",
      workflow_id: workflowId,
      version: 1,
      name,
      description: "Workflow minimal valide.",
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

function baseTemplates() {
  return [
    {
      template_id: "template.reconcile-csv",
      version: 1,
      label: "Rapprocher deux fichiers CSV",
      summary: "Compare deux exports CSV.",
      mode: "forbidden",
      recommended: true,
      prerequisites: [],
      required_sources: ["csv_file"],
    },
    {
      template_id: "template.supervised-triage",
      version: 1,
      label: "Triage supervisé",
      summary: "Supervise le classement avec modèle borné.",
      mode: "supervised",
      recommended: false,
      prerequisites: ["active_provider_profile"],
      required_sources: [],
    },
    {
      template_id: "template.report-digest",
      version: 1,
      label: "Synthèse hebdomadaire",
      summary: "Consolide les rapports.",
      mode: "forbidden",
      recommended: false,
      prerequisites: [],
      required_sources: [],
    },
  ];
}

function makeFetchJsonResponse(body: unknown, okStatus = true): Response {
  return new Response(JSON.stringify(body), {
    status: okStatus ? 200 : 503,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("M309 v2 — Shard E (Workflows, Automations, Runs & AiLogicAssistModal)", () => {
  it("AUI-3405, AUI-3406, AUI-3407 : AiLogicAssistModal résout une cible unique cohérente, écarte les modèles entreprise désactivés et bloque un profil d’espace sans catalogue", async () => {
    const user = userEvent.setup();

    // AUI-3405 : persistentWorkspace.model_profile_id seul sans profils daemon ni catalogue ne doit jamais activer Analyser avec l’IA.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("catalogue indisponible"))),
    );
    const emptyTransport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    const r1 = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession(),
          persistentWorkspace: makePersistentWorkspace({ model_profile_id: "astra-6.3" }),
          allowLocalApiKeys: false,
        })}
      >
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={emptyTransport}
          projectId={P1}
          domain="workflow"
          errorSummary="Erreur de schéma"
          currentValue={makeSimpleWorkflowJson()}
          modelPolicy="allowed_bounded"
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("ai-logic-assist-fallback")).toBeVisible();
    expect(screen.queryByTestId("ai-logic-assist-btn-item-l1298")).toBeNull();
    r1.unmount();

    // AUI-3406 : catalogue entreprise "Astra 6.3" vs profil projet distinct "local-other" v3 -> cible unique cohérente.
    const catalogMismatch: DynamicModelCatalogResponse = {
      source: "gateway",
      fetched_at: "2026-12-27T12:00:00Z",
      policy_locked: true,
      default_model_id: "astra-6.3",
      models: [
        {
          id: "astra-6.3",
          display_name: "Astra 6.3",
          provider: "gateway",
          capabilities: ["reasoning"],
          status: "active",
          is_default: true,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(makeFetchJsonResponse(catalogMismatch))),
    );
    const mismatchTransport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ project_id }) =>
          ok({
            profiles:
              project_id === P1
                ? [
                    makeProfileRow({
                      id: "prof-project-other",
                      version: 3,
                      providerKind: "openai",
                      model: "local-other",
                      qualification: "qualified",
                      placementClass: "local_loopback",
                      dataLocality: "local_only",
                    }),
                  ]
                : [],
            next_after_profile_id: null,
          }),
        GetConversation: ({ payload }) =>
          ok(
            makeConversationResult({
              conversationId: String(payload.conversation_id),
              turnState: "failed",
              turnReason: "provider_error",
              profileId: "prof-project-other",
              profileVersion: 3,
              modelId: "local-other",
            }),
          ),
      },
      commands: {
        SendHumanMessage: (cmd) => receipt(cmd),
      },
    });
    const r2 = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession(),
          persistentWorkspace: null,
          allowLocalApiKeys: false,
        })}
      >
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={mismatchTransport}
          projectId={P1}
          domain="workflow"
          errorSummary="Erreur budget"
          currentValue={makeSimpleWorkflowJson()}
          modelPolicy="allowed_bounded"
        />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByText(/Modèle autorisé prêt : local-other/i)).toBeVisible();
    });
    await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
    await waitFor(() => {
      expect(mismatchTransport.commands("SendHumanMessage")).toHaveLength(1);
    });
    expect(mismatchTransport.commands("SendHumanMessage")[0]?.request.payload).toMatchObject({
      assistant_request: {
        profile_id: "prof-project-other",
        profile_version: 3,
        model_policy: "allowed_bounded",
      },
    });
    expect(await screen.findByText(/Le modèle « local-other »/i)).toBeVisible();
    r2.unmount();

    // AUI-3407 : default_model_id désactivé (status="disabled", is_default=true) est ignoré au profit du modèle actif admissible.
    const catalogDisabledDefault: DynamicModelCatalogResponse = {
      source: "gateway",
      fetched_at: "2026-12-27T12:00:00Z",
      policy_locked: true,
      default_model_id: "m-disabled",
      models: [
        {
          id: "m-disabled",
          display_name: "Modèle Désactivé",
          provider: "gateway",
          capabilities: [],
          status: "disabled",
          is_default: true,
        },
        {
          id: "m-active",
          display_name: "Modèle Actif",
          provider: "gateway",
          capabilities: [],
          status: "active",
          is_default: false,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(makeFetchJsonResponse(catalogDisabledDefault))),
    );
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession(),
          persistentWorkspace: null,
          allowLocalApiKeys: false,
        })}
      >
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={emptyTransport}
          projectId={P1}
          domain="workflow"
          errorSummary="Erreur"
          currentValue={makeSimpleWorkflowJson()}
          modelPolicy="allowed_bounded"
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText(/Modèle autorisé prêt : Modèle Actif/i)).toBeVisible();
    expect(screen.queryByText(/Modèle Désactivé/)).toBeNull();
  });

  it("AUI-3408, AUI-4476, AUI-4477 : AiLogicAssistModal applique local_only de bout en bout, qualifie par concurrence bornée et valide strictement les propositions JSON", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn(() =>
      Promise.resolve(
        makeFetchJsonResponse({
          source: "gateway",
          fetched_at: "2026-12-27T12:00:00Z",
          policy_locked: true,
          default_model_id: "cloud-gw",
          models: [
            {
              id: "cloud-gw",
              display_name: "Cloud Gateway",
              provider: "gateway",
              capabilities: [],
              status: "active",
              is_default: true,
            },
          ],
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    // AUI-3408 (cas sans modèle local qualifié) : ne consulte pas le catalogue entreprise et explique l’indisponibilité local_only.
    const cloudOnlyTransport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ok({
          profiles: [
            makeProfileRow({
              id: "prof-cloud",
              providerKind: "openai",
              model: "gpt-cloud",
              qualification: "qualified",
              placementClass: "external_cloud",
              dataLocality: "approved_remote",
            }),
          ],
          next_after_profile_id: null,
        }),
      },
    });
    const rLocalMissing = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession(),
          allowLocalApiKeys: false,
        })}
      >
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={cloudOnlyTransport}
          projectId={P1}
          domain="workflow"
          errorSummary="Erreur locale"
          currentValue={makeSimpleWorkflowJson()}
          modelPolicy="local_only"
        />
      </RuntimeContext.Provider>,
    );
    expect(
      await screen.findByText(/politique limite l’exécution aux modèles locaux/i),
    ).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
    rLocalMissing.unmount();

    // AUI-4477 + AUI-3408 + AUI-4476 : concurrence bornée (max 3), publication progressive dès le 1er qualifié, envoi local_only et rejet JSON incomplet.
    let inFlight = 0;
    let peakInFlight = 0;
    const deferredResolvers = new Map<string, (resp: QueryResponse) => void>();
    const fiveProfiles = Array.from({ length: 5 }, (_, idx) =>
      makeProfileRow({
        id: `prof-local-${String(idx + 1)}`,
        providerKind: "ollama",
        model: `llama-local-${String(idx + 1)}`,
        qualification: "required",
        placementClass: "local_loopback",
        dataLocality: "local_only",
      }),
    );
    let replyBody = '```json\n{"schema_version": "unleash.workflow.v1.2"}\n```';
    const boundedTransport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ project_id }) =>
          ok({
            profiles: project_id === P1 ? fiveProfiles : [],
            next_after_profile_id: null,
          }),
        GetProviderProfile: ({ payload }) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          const pid = String(payload.profile_id);
          return new Promise<QueryResponse>((resolveResp) => {
            deferredResolvers.set(pid, (res) => {
              inFlight -= 1;
              resolveResp(res);
            });
          });
        },
        GetConversation: ({ payload }) =>
          ok(
            makeConversationResult({
              conversationId: String(payload.conversation_id),
              turnState: "completed",
              profileId: "prof-local-1",
              profileVersion: 1,
              modelId: "llama-local-1",
              replyBody,
            }),
          ),
      },
      commands: {
        SendHumanMessage: (cmd) => receipt(cmd),
      },
    });
    const rBounded = render(
      <AiLogicAssistModal
        isOpen
        onClose={vi.fn()}
        transport={boundedTransport}
        projectId={P1}
        domain="workflow"
        errorSummary="Erreur de champ"
        currentValue={makeSimpleWorkflowJson("Original")}
        modelPolicy="local_only"
      />,
    );
    await waitFor(() => {
      expect(deferredResolvers.size).toBe(3);
    });
    expect(peakInFlight).toBeLessThanOrEqual(3);

    // Résoudre le premier profil en qualifié alors que les 2 autres sont encore en attente -> immédiatement utilisable.
    await act(async () => {
      deferredResolvers.get("prof-local-1")?.(
        ok(
          makeProfileDetail({
            id: "prof-local-1",
            providerKind: "ollama",
            qualification: "qualified",
          }),
        ),
      );
      await Promise.resolve();
    });
    expect(await screen.findByText(/Modèle autorisé prêt : llama-local-1/i)).toBeVisible();

    // Envoi sous local_only avec proposition JSON incomplète -> model_policy="local_only" et repli correctif local (pas "vérifiée").
    await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
    await waitFor(() => {
      expect(boundedTransport.commands("SendHumanMessage")).toHaveLength(1);
    });
    expect(boundedTransport.commands("SendHumanMessage")[0]?.request.payload).toMatchObject({
      assistant_request: {
        profile_id: "prof-local-1",
        profile_version: 1,
        model_policy: "local_only",
      },
    });
    expect(await screen.findByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
      /Correction locale déterministe/i,
    );

    // Proposition JSON complète et conforme -> libellé honnête sans jamais dire « vérifiée ».
    replyBody = `Voici une correction :\n\`\`\`json\n${makeSimpleWorkflowJson("Corrigé IA")}\n\`\`\``;
    await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
    await waitFor(() => {
      const badge = screen.getByTestId("ai-logic-assist-patch-source");
      expect(badge).toHaveTextContent(/Proposition structurée du modèle/i);
      expect(badge).not.toHaveTextContent(/vérifiée/i);
    });
    rBounded.unmount();
  });

  it("AUI-3841, AUI-3842, AUI-4254 : WorkflowGraph traduit les codes d’échec et actions, relie l’infobulle de liaison et VisualWorkflowEditor marque les choix v1 indisponibles", async () => {
    const user = userEvent.setup();
    const graph: WorkflowGraphData = {
      truncated: false,
      nodes: [
        { id: "in", label: "Entrée", kind: "input", column: 0, row: 0 },
        {
          id: "step_a",
          label: "Collecte",
          kind: "action",
          column: 1,
          row: 0,
          state: "failed",
          observation: { instances: 2, workers: 1, actions: 2 },
          technical: {
            id: "step_a",
            instances: [
              {
                step_id: "s1",
                step_attempt: 1,
                state: "failed",
                duration_ms: 42,
                failure_code: "SOURCE_INCOMPLETE",
              },
              {
                step_id: "s2",
                step_attempt: 2,
                state: "failed",
                duration_ms: 15,
                failure_code: "CUSTOM_UNKNOWN_CODE",
              },
            ],
            actions: [
              { action_id: "a1", action_type: "write_report", state: "observed_success" },
              { action_id: "a2", action_type: "custom_sync_op", state: "observed_failure" },
            ],
            terminal_observation: {
              state: "failed",
              code: "DONE_NOT_MET",
            },
          },
        },
      ],
      edges: [{ from: "in", to: "step_a", label: "Début" }],
    };

    render(<WorkflowGraph graph={graph} title="Graphe observé" />);

    // AUI-3842 : focus sur une liaison associe aria-describedby à l'id de l'infobulle role="tooltip".
    const edgeEl = screen.getByRole("button", { name: /Entrée → Collecte · Début/ });
    fireEvent.focus(edgeEl);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.id).toMatch(/-edge-hint$/);
    expect(edgeEl.getAttribute("aria-describedby")).toContain(tooltip.id);

    // AUI-3841 : inspecteur affiche motifs français + repli explicite + conserve les codes techniques.
    await user.click(screen.getByRole("button", { name: /^Collecte ·/ }));
    const inspector = await screen.findByTestId("workflow-graph-inspector");
    expect(inspector).toHaveTextContent("Source incomplète");
    expect(inspector).toHaveTextContent("SOURCE_INCOMPLETE");
    expect(inspector).toHaveTextContent("Motif technique non répertorié");
    expect(inspector).toHaveTextContent("CUSTOM_UNKNOWN_CODE");
    expect(inspector).toHaveTextContent("Écriture du rapport");
    expect(inspector).toHaveTextContent("write_report");
    expect(inspector).toHaveTextContent("Action technique non répertoriée");
    expect(inspector).toHaveTextContent("Condition de succès non satisfaite");
    expect(inspector).toHaveTextContent("DONE_NOT_MET");

    // AUI-4254 : choix v1 indisponibles marqués et règles CSS :hover filtrées sur :not(:disabled).
    const v1Source = JSON.stringify({
      schema_version: "unleash.workflow.v1",
      workflow_id: "wf.v1",
      version: 1,
      name: "V1",
      model_policy: "forbidden",
      budget: { max_duration_seconds: 30, max_step_activations: 2 },
      body: { id: "root", kind: "fail", code: "DONE", message: "ok" },
      completion: { success_when: { op: "exists", path: "/results/root/status" } },
    });
    const transport = new FixtureTransport({
      queries: {
        SearchRoles: ok({ items: [] }),
      },
    });
    render(
      <VisualWorkflowEditor
        source={v1Source}
        onSourceChange={vi.fn()}
        transport={transport}
        projectId={P1}
        actionCatalogue={[]}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Ajouter une étape" }));
    const actionChoice = screen.getByRole("button", { name: /^Action / });
    const loopChoice = screen.getByRole("button", { name: /^Pour chaque élément / });
    expect(actionChoice).toBeDisabled();
    expect(actionChoice).toHaveAttribute("data-unavailable-v1", "true");
    expect(actionChoice).toHaveTextContent(/Indisponible au format v1/i);
    expect(loopChoice).toBeDisabled();
    expect(loopChoice).toHaveAttribute("data-unavailable-v1", "true");
    const cssText = readFileSync(
      resolve(__dirname, "../components/workflows/visualWorkflowEditor.css"),
      "utf-8",
    );
    expect(cssText).toMatch(/\.visual-workflow-category:hover:not\(:disabled\)/);
  });

  it("AUI-4242, AUI-4471, AUI-4510 : WorkflowRunFlowChart défile horizontalement sans bouger la page, affiche une piste indéterminée si tronquée et WorkflowRoleContract permet de relire un rôle en erreur", async () => {
    const user = userEvent.setup();
    const scrollIntoViewSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoViewSpy,
    });

    const steps1: LiveWorkflowStepProgress[] = [
      { id: "s1", label: "Étape 1", state: "running" },
      { id: "s2", label: "Étape 2", state: "pending" },
    ];
    const steps2: LiveWorkflowStepProgress[] = [
      { id: "s1", label: "Étape 1", state: "succeeded" },
      { id: "s2", label: "Étape 2", state: "running" },
    ];

    // AUI-4242 & AUI-4471 : aucun scrollIntoView vertical + barre indéterminée 32% sur running/paused/failed tronqués, 100% sur succeeded.
    const { rerender } = render(
      <WorkflowRunFlowChart
        runId={RUN_1}
        state="running"
        stepsCoverageTruncated
        liveSteps={steps1}
      />,
    );
    const bar = screen.getByTestId("workflow-run-progress-bar");
    expect(bar).toHaveAttribute("data-indeterminate", "true");
    expect(bar).not.toHaveAttribute("aria-valuenow");
    const fill = bar.querySelector<HTMLElement>(".ui-flow-progress-fill");
    expect(fill?.style.width).toBe("32%");
    expect(fill).toHaveAttribute("data-status", "indeterminate");

    rerender(
      <WorkflowRunFlowChart
        runId={RUN_1}
        state="paused"
        stepsCoverageTruncated
        liveSteps={steps2}
      />,
    );
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(bar.querySelector<HTMLElement>(".ui-flow-progress-fill")?.style.width).toBe("32%");
    expect(bar.querySelector<HTMLElement>(".ui-flow-progress-fill")).toHaveAttribute(
      "data-status",
      "paused",
    );

    rerender(
      <WorkflowRunFlowChart
        runId={RUN_1}
        state="succeeded"
        stepsCoverageTruncated
        liveSteps={[{ id: "s1", label: "Étape 1", state: "succeeded" }]}
      />,
    );
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(bar.querySelector<HTMLElement>(".ui-flow-progress-fill")?.style.width).toBe("100%");

    // AUI-4510 : WorkflowRoleContract distingue panne de lecture (Réessayer) et version introuvable (NotFoundOrHidden).
    let roleCall = 0;
    const roleTransport = new FixtureTransport({
      queries: {
        GetRoleVersion: () => {
          roleCall += 1;
          if (roleCall === 1) {
            return Promise.reject(rpcError("InternalError", "Service occupé"));
          }
          if (roleCall === 2) {
            return ok({
              entry_kind: "role",
              id: "role.analyst",
              version: 1,
              scope_kind: "project",
              namespace: "demo",
              version_id: VER_1,
              content_hash: DIGEST_1,
              model_policy: { policy_ref: { id: "policy.default", version: 1 } },
              skills: [],
            });
          }
          return Promise.reject(rpcError("NotFoundOrHidden", "Introuvable"));
        },
      },
    });
    render(
      <WorkflowRoleContract
        transport={roleTransport}
        projectId={P1}
        id="role.analyst"
        version={1}
      />,
    );
    const errBox = await screen.findByTestId("workflow-role-read-error");
    expect(errBox).toHaveTextContent(/Service occupé/i);
    await user.click(within(errBox).getByRole("button", { name: "Réessayer" }));
    expect(await screen.findByText(/policy\.default · version 1/i)).toBeVisible();

    render(
      <WorkflowRoleContract
        transport={roleTransport}
        projectId={P1}
        id="role.missing"
        version={2}
      />,
    );
    expect(await screen.findByTestId("workflow-role-not-found")).toHaveTextContent(
      /introuvable dans ce registre/i,
    );
  });

  it("AUI-4241, AUI-4478, AUI-4859, AUI-4883 : WorkflowRunPanel borne le sélecteur de lot, réconcilie StartRun incertain, subordonne son titre en h3 et désactive les filtres en erreur", async () => {
    const user = userEvent.setup();
    let receiptState = "pending";
    let listRunsShouldFail = true;
    const transport = new FixtureTransport({
      queries: {
        ListRuns: () => {
          if (listRunsShouldFail) {
            return Promise.reject(rpcError("Unavailable", "Daemon indisponible"));
          }
          return ok({
            project_id: P1,
            coverage: { status: "complete" },
            next_cursor: null,
            items: [{ run_id: RUN_1, workflow_version_id: VER_1, state: "prepared" }],
          });
        },
        ListWorkflows: ok({ items: [] }),
        GetRun: ok({
          project_id: P1,
          run_id: RUN_1,
          state: "prepared",
          purpose: "operational",
          revision: 1,
          mission_id: "m-1",
          workflow_version_id: VER_1,
          definition_hash: DIGEST_1,
          effective_bundle_hash: DIGEST_1,
          plan: { steps: [] },
          for_each_cursors: [
            {
              step_id: "step_collect_invoices_very_long_identifier_alpha",
              loop_id: "boucle_traitement_factures_tres_long_nom_europe",
              next_index: 2,
              item_count: 10,
              phase: "body",
            },
            {
              step_id: "step_collect_invoices_very_long_identifier_beta",
              loop_id: "boucle_traitement_factures_tres_long_nom_europe",
              next_index: 5,
              item_count: 10,
              phase: "body",
            },
          ],
          steps: [],
          replay_actions: [],
          replay_workers: [],
        }),
        GetWorkflowVersion: ok({
          workflow_version_id: VER_1,
          definition: parseWorkflowSource(makeSimpleWorkflowJson()),
        }),
        GetCommandReceipt: ({ payload }) =>
          ok({
            authority_generation: "00000000-0000-4000-8000-000000000099",
            lineage_status: "current",
            provenance_ref: null,
            receipt: {
              command_id: String(payload.command_id),
              aggregate_id: RUN_1,
              state: receiptState,
            },
          }),
      },
      commands: {
        StartRun: () =>
          Promise.reject(
            rpcError("OutcomeUnknown", "Réponse perdue pendant le démarrage", {
              retry_class: "after_reconciliation",
            }),
          ),
      },
    });

    window.history.replaceState(null, "", `/?run=${RUN_1}&runProject=${P1}`);
    render(
      <ProjectContext.Provider value={{ projectId: P1, setProjectId: vi.fn(), workspace: null }}>
        <WorkflowRunPanel transport={transport} />
      </ProjectContext.Provider>,
    );

    // AUI-4859 : titre subordonné en h3.
    const heading = await screen.findByRole("heading", { name: "Exécutions de workflow" });
    expect(heading.tagName).toBe("H3");

    // AUI-4883 : filtres désactivés avec explication tant que ListRuns échoue sans page chargée.
    expect(await screen.findByTestId("workflow-run-filters-unavailable-note")).toBeVisible();
    expect(screen.getByLabelText("Exécutions non terminées")).toBeDisabled();
    expect(screen.getByLabelText("Filtrer par nom ou état")).toBeDisabled();

    // AUI-4241 : sélecteur de lot borné à 100 % avec nom complet affiché sous le contrôle.
    const batchSelect = await screen.findByRole("combobox", { name: "Lot du diagramme" });
    expect(batchSelect).toHaveClass("control-input");
    expect(batchSelect.style.maxWidth).toBe("100%");
    await user.selectOptions(batchSelect, batchSelect.querySelectorAll("option")[1]?.value ?? "");
    expect(await screen.findByTestId("workflow-run-batch-full-name")).toHaveTextContent(
      /boucle_traitement_factures_tres_long_nom_europe/i,
    );

    // AUI-4478 : StartRun OutcomeUnknown -> reçu non concluant garde verrouillé, reçu refusé réconcilie aussi feedback et réactive Démarrer.
    listRunsShouldFail = false;
    await user.click(screen.getByRole("button", { name: "Démarrer l’exécution" }));
    const inspectBtn = await screen.findByRole("button", { name: "Inspecter le reçu" });
    await user.click(inspectBtn);
    expect(await screen.findByTestId("workflow-run-receipt-inconclusive")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Réactualiser et déverrouiller les commandes" }),
    ).toBeNull();

    receiptState = "rejected";
    await user.click(screen.getByRole("button", { name: "Inspecter le reçu" }));
    const unlockBtn = await screen.findByRole("button", {
      name: "Réactualiser et déverrouiller les commandes",
    });
    await user.click(unlockBtn);
    expect(await screen.findByTestId("workflow-run-start-reconciled")).toBeVisible();
    expect(screen.getByRole("button", { name: "Démarrer l’exécution" })).toBeEnabled();
  });

  it("AUI-4879, AUI-4880, AUI-4881, AUI-4882 : WorkflowRunPanel propose les deux pistes sur liste vide, WorkflowsSpace distingue les créations par modèle, remplace l’icône hamburger et replie les choix sur mobile", async () => {
    const emptyTransport = new FixtureTransport({
      queries: {
        ListProjects: ok([{ project_id: P1, name: "Atlas" }]),
        ListRuns: ok({
          project_id: P1,
          coverage: { status: "complete" },
          next_cursor: null,
          items: [],
        }),
        ListWorkflows: ok({ items: [] }),
      },
    });

    // AUI-4882 (mobile 390px) : choix de création repliés dans un <details> fermé.
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("max-width: 640px"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const mobileView = render(
      <ProjectContext.Provider value={{ projectId: P1, setProjectId: vi.fn(), workspace: null }}>
        <WorkflowsSpace transport={emptyTransport} />
      </ProjectContext.Provider>,
    );
    const disclosure = await screen.findByTestId("workflow-start-choices-disclosure");
    expect(disclosure).toBeInstanceOf(HTMLDetailsElement);
    expect(disclosure).not.toHaveAttribute("open");

    // AUI-4880 & AUI-4881 : libellés distincts + icône de grille (pas les 3 traits sequence).
    expect(screen.getByTestId("workflow-wizard-open")).toHaveTextContent(
      "Créer un workflow à partir d’un modèle",
    );
    const templateCard = screen.getByTestId("workflow-start-template");
    expect(templateCard).toHaveTextContent("Préparer une automatisation avec mes données");
    expect(templateCard.querySelector('path[d="M3 5h12M3 9h12M3 13h12"]')).toBeNull();

    // AUI-4879 : état vide en mode opérateur propose les deux pistes (Décrire un workflow + Créer depuis un modèle).
    expect(await screen.findByRole("button", { name: "Décrire un workflow" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer depuis un modèle" })).toBeVisible();
    mobileView.unmount();

    // AUI-4879 en session lecture seule : aucun bouton de création dans l’état vide.
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession({ read_only: true }),
        })}
      >
        <ProjectContext.Provider value={{ projectId: P1, setProjectId: vi.fn(), workspace: null }}>
          <WorkflowRunPanel
            transport={emptyTransport}
            onPublishWorkflow={vi.fn()}
            onCreateWorkflow={vi.fn()}
          />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText(/Aucune exécution sur cette page/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Décrire un workflow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Créer depuis un modèle" })).toBeNull();
  });

  it("AUI-3839, AUI-4497, AUI-4498 : WorkflowCreationWizard conserve la saisie par sessionStorage sans fuite URL, protège l’issue incertaine et fige les champs pendant l’enregistrement", async () => {
    const user = userEvent.setup();
    const createDeferredCmd = createDeferred<CommandReceipt>();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([{ project_id: P1, name: "Atlas" }]),
        GetWorkflowDraft: () => Promise.reject(rpcError("NotFound", "Absent")),
        GetCommandReceipt: () => Promise.reject(rpcError("NotFound", "Absent")),
      },
      commands: {
        CreateWorkflowDraft: () => createDeferredCmd.promise,
      },
    });

    // AUI-3839 : saisie à l’étape 2 sauvegardée dans sessionStorage (jamais dans l’URL) et restaurée après rechargement.
    const first = render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={P1}
        onCreated={vi.fn()}
      />,
    );
    await user.click(screen.getByTestId("workflow-wizard-next"));
    const nameInput = screen.getByLabelText("Nom du workflow");
    fireEvent.change(nameInput, { target: { value: "Mon workflow persisté" } });
    expect(window.location.search).not.toContain("Mon+workflow");
    expect(window.location.search).toContain("wizardStep=2");
    const savedSearchBeforeReload = window.location.search;
    first.unmount();
    window.history.replaceState(null, "", `/${savedSearchBeforeReload}`);

    const restored = render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={P1}
        onCreated={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("workflow-wizard-restored-session-notice")).toBeVisible();
    expect(screen.getByLabelText("Nom du workflow")).toHaveValue("Mon workflow persisté");

    // AUI-4498 : pendant saving, champs et Retour sont figés.
    await user.click(screen.getByTestId("workflow-wizard-save"));
    expect(screen.getByLabelText("Nom du workflow")).toBeDisabled();
    expect(screen.getByLabelText("Objectif")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retour" })).toBeDisabled();

    // AUI-4497 : issue incertaine conserve la référence, bloque la recréation tant que non vérifiée, puis débloque après vérification négative.
    await act(async () => {
      createDeferredCmd.reject(
        rpcError("OutcomeUnknown", "Délai dépassé", { retry_class: "after_reconciliation" }),
      );
      await Promise.resolve();
    });
    expect(await screen.findByTestId("workflow-wizard-uncertain-outcome")).toBeVisible();
    expect(screen.getByTestId("workflow-wizard-save")).toBeDisabled();
    await user.click(screen.getByTestId("workflow-wizard-verify-uncertain"));
    await waitFor(() => {
      expect(screen.getByTestId("workflow-wizard-save")).toBeEnabled();
    });
    restored.unmount();

    // AUI-3839 (sans sessionStorage) : avertit que les valeurs par défaut du modèle ont été rétablies.
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/?wizardStep=2");
    render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={P1}
        onCreated={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("workflow-wizard-restored-defaults-notice")).toBeVisible();
  });

  it("AUI-4479, AUI-4480, AUI-4481 : WorkflowScaleWorkbench distingue le consentement valider vs simuler, remonte une erreur de boucle après validation et unifie le ton avertissement", async () => {
    const user = userEvent.setup();
    const loopDoc = makeLoopWorkflowJson();
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ok({ items: [] }),
        ListRuns: ok({ items: [], next_cursor: null }),
        SearchRoles: ok({ items: [] }),
        GetWorkflowValidation: () =>
          ok({
            project_id: P1,
            draft_id: DRAFT_A,
            draft_revision: 2,
            validation_report_id: VAL_1,
            status: "valid",
            normalized_digest: DIGEST_1,
            diagnostics: [],
          }),
      },
      commands: {
        SaveWorkflowDraft: (cmd) => receipt(cmd),
        ValidateWorkflowDraft: (cmd) =>
          receipt(cmd, "completed", { result_ref: `workflow-validation:${VAL_1}` }),
        SimulateWorkflow: (cmd) =>
          receipt(cmd, "completed", { result_ref: `workflow-simulation:${SIM_1}` }),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={P1}
        onNavigateRuns={vi.fn()}
        initialSnapshot={{
          draftId: DRAFT_A,
          draftRevision: 1,
          draftSource: loopDoc,
          workflowId: "wf.loop",
          expectedPrevVersion: 0,
          dirty: true,
          stage: "graph",
          intent: "",
          intentSource: null,
        }}
      />,
    );

    // AUI-4479 : Valider la syntaxe sur brouillon modifié propose « Enregistrer puis valider » et ne lance PAS SimulateWorkflow.
    await user.click(screen.getByTestId("workflow-validate-syntax-button"));
    const consentBox = await screen.findByTestId("workflow-simulation-save-required");
    expect(within(consentBox).getByTestId("workflow-simulation-consent-save")).toHaveTextContent(
      "Enregistrer puis valider",
    );
    await user.click(within(consentBox).getByTestId("workflow-simulation-consent-save"));
    await waitFor(() => {
      expect(transport.commands("ValidateWorkflowDraft")).toHaveLength(1);
    });
    expect(transport.commands("SimulateWorkflow")).toHaveLength(0);

    // AUI-4480 : boucle avec JSON objet (non tableau) remonte l'erreur directement dans le workbench après validation.
    await user.click(
      screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
    );
    await user.click(screen.getByRole("button", { name: "Préremplir 1 élément" }));
    const fixtureInput = screen.getByLabelText("Valeurs JSON pour /input/items");
    fireEvent.change(fixtureInput, { target: { value: '{"not":"array"}' } });
    await user.click(screen.getByRole("button", { name: "Revoir les étapes" }));
    await user.click(screen.getByTestId("workflow-dry-run-button"));
    const loopErr = await screen.findByTestId("workflow-workbench-loop-fixture-error");
    expect(loopErr).toHaveTextContent(/doit être un tableau JSON/i);
    expect(
      within(loopErr).getByRole("button", { name: "Corriger les données de boucle" }),
    ).toBeVisible();

    // AUI-4481 : WorkflowScaleWorkbench applique wf-dry-run-warning et space-warning-box quand completionSatisfied=false.
    cleanup();
    const simpleJson = makeSimpleWorkflowJson();
    const simpleDoc = parseWorkflowSource(simpleJson);
    const { rerender } = render(
      <WorkflowScaleWorkbench
        definition={simpleDoc}
        sourceText={simpleJson}
        onUpdateDocument={vi.fn()}
        onCloneWorkflow={vi.fn()}
        onImportWorkflowJson={vi.fn()}
        onDryRun={vi.fn()}
        dryRunReport={{
          status: "valid",
          validationReportId: VAL_1,
          normalizedDigest: DIGEST_1,
          diagnostics: [],
        }}
        simulationReport={{
          simulationId: SIM_1,
          resultStatus: "completed",
          completionSatisfied: false,
          failureCode: null,
          exploredPathsCount: 1,
          maxPaths: 8,
          fixtureKeys: [],
          visited: ["root"],
          unexploredBranches: [],
          limitations: [],
        }}
        dryRunVisible
        validationStatusLabel="Validé"
      />,
    );
    expect(screen.getByTestId("workflow-dry-run-card")).toHaveClass("wf-dry-run-warning");
    expect(screen.getByTestId("workflow-workbench-simulation-result")).toHaveClass(
      "space-warning-box",
    );
    rerender(
      <WorkflowScaleWorkbench
        definition={simpleDoc}
        sourceText={simpleJson}
        onUpdateDocument={vi.fn()}
        onCloneWorkflow={vi.fn()}
        onImportWorkflowJson={vi.fn()}
        onDryRun={vi.fn()}
        dryRunReport={{
          status: "valid",
          validationReportId: VAL_1,
          normalizedDigest: DIGEST_1,
          diagnostics: [],
        }}
        simulationReport={{
          simulationId: SIM_1,
          resultStatus: "completed",
          completionSatisfied: true,
          failureCode: null,
          exploredPathsCount: 1,
          maxPaths: 8,
          fixtureKeys: [],
          visited: ["root"],
          unexploredBranches: [],
          limitations: [],
        }}
        dryRunVisible
        validationStatusLabel="Validé"
      />,
    );
    expect(screen.getByTestId("workflow-dry-run-card")).toHaveClass("wf-dry-run-valid");
  });

  it("AUI-4494, AUI-4495, AUI-4496 : WorkflowsSpace consomme la cible de navigation une seule fois, recharge les brouillons après échec et protège un brouillon local modifié", async () => {
    const user = userEvent.setup();
    let createMode: "uncertain" | "ok" = "uncertain";
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([{ project_id: P1, name: "Atlas" }]),
        ListRuns: ok({
          project_id: P1,
          coverage: { status: "complete" },
          next_cursor: null,
          items: [],
        }),
        ListWorkflows: ok({ items: [] }),
        SearchRoles: ok({ items: [] }),
        ListGuidedTemplates: ok(baseTemplates()),
        SearchEvents: ok({ items: [], next_cursor: null }),
      },
      commands: {
        CreateWorkflowDraft: (cmd) =>
          createMode === "uncertain"
            ? Promise.reject(
                rpcError("OutcomeUnknown", "Coupure réseau", {
                  retry_class: "after_reconciliation",
                }),
              )
            : receipt(cmd),
        ValidateWorkflowDraft: (cmd) => receipt(cmd),
      },
    });

    const navTarget1: NavigationTarget = { kind: "run", projectId: P1, id: RUN_1, nonce: 1 };
    const { rerender } = render(
      <NavigationTargetContext.Provider value={navTarget1}>
        <ProjectContext.Provider value={{ projectId: P1, setProjectId: vi.fn(), workspace: null }}>
          <WorkflowsSpace transport={transport} />
        </ProjectContext.Provider>
      </NavigationTargetContext.Provider>,
    );

    // AUI-4494 + M321 LEV-13 : après consommation de nonce=1, quitter Exécutions vers Journal et Automatisations (via Modèles & Brouillons) reste sur l’onglet choisi.
    await user.click(screen.getByRole("button", { name: "Journal" }));
    expect(await screen.findByRole("heading", { name: "Workflows · Journal" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Modèles & Brouillons" }));
    await user.click(screen.getByTestId("workflow-mode-automations"));
    expect(
      await screen.findByRole("heading", { name: "Workflows · Automatisations" }),
    ).toBeVisible();

    // Un nouveau nonce=2 revient sur Exécutions.
    rerender(
      <NavigationTargetContext.Provider value={{ ...navTarget1, nonce: 2 }}>
        <ProjectContext.Provider value={{ projectId: P1, setProjectId: vi.fn(), workspace: null }}>
          <WorkflowsSpace transport={transport} />
        </ProjectContext.Provider>
      </NavigationTargetContext.Provider>,
    );
    expect(await screen.findByRole("heading", { name: "Workflows" })).toBeVisible();

    // AUI-4495 : après un échec incertain de l’assistant, « Actualiser les brouillons » bascule vers Brouillons et relit ListWorkflows.
    await user.click(screen.getByTestId("workflow-wizard-open"));
    await user.click(screen.getByTestId("workflow-wizard-next"));
    await user.click(screen.getByTestId("workflow-wizard-save"));
    expect(await screen.findByTestId("workflow-wizard-uncertain-outcome")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Fermer l’assistant workflow" }));
    const beforeRefreshCalls = transport.queries("ListWorkflows").length;
    await user.click(screen.getByRole("button", { name: "Actualiser les brouillons" }));
    expect(
      await screen.findByRole("heading", { name: "Workflows · Brouillons & Validation" }),
    ).toBeVisible();
    await waitFor(() => {
      expect(transport.queries("ListWorkflows").length).toBeGreaterThan(beforeRefreshCalls);
    });

    // AUI-4496 : modifier le brouillon courant puis créer un brouillon depuis l’assistant demande confirmation et permet le retour au brouillon local précédent.
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    const sourceField = screen.getByLabelText(/Définition du workflow/i);
    fireEvent.change(sourceField, {
      target: {
        value: makeSimpleWorkflowJson("Mon brouillon modifié localement", "wf.local.edit"),
      },
    });
    createMode = "ok";
    await user.click(screen.getByTestId("workflow-wizard-open"));
    await user.click(screen.getByTestId("workflow-wizard-next"));
    await user.click(screen.getByTestId("workflow-wizard-save"));
    const replaceDialog = await screen.findByTestId("workflow-created-draft-replace-confirm");
    expect(replaceDialog).toBeVisible();
    await user.click(
      within(replaceDialog).getByRole("button", {
        name: /Ouvrir le nouveau brouillon/i,
      }),
    );
    const preservedBanner = await screen.findByTestId("workflow-preserved-local-draft-banner");
    expect(preservedBanner).toHaveTextContent(/wf\.local\.edit/);
    await user.click(
      within(preservedBanner).getByRole("button", { name: "Revenir au brouillon local précédent" }),
    );
    await waitFor(() => {
      expect(screen.getByLabelText(/Définition du workflow/i)).toHaveValue(
        makeSimpleWorkflowJson("Mon brouillon modifié localement", "wf.local.edit"),
      );
    });
  });

  it("AUI-4589, AUI-4590, AUI-4597 : WorkflowDraftsSection confirme l’import JSON et le retour au conflit sur brouillon modifié dans des dialogues modaux focalisés", async () => {
    const user = userEvent.setup();
    let rejectImportCreate = true;
    const draftASource = makeSimpleWorkflowJson("Brouillon A", "wf.a");
    const draftBSource = makeSimpleWorkflowJson("Brouillon B", "wf.b");
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) =>
          ok({
            items:
              payload.visibility === "draft"
                ? [
                    {
                      workflow_id: "wf.a",
                      workflow_version_id: DRAFT_A,
                      version: 1,
                      status: "draft",
                    },
                    {
                      workflow_id: "wf.b",
                      workflow_version_id: DRAFT_B,
                      version: 1,
                      status: "draft",
                    },
                  ]
                : [],
          }),
        ListRuns: ok({ items: [], next_cursor: null }),
        SearchRoles: ok({ items: [] }),
        GetWorkflowDraft: ({ payload }) =>
          ok({
            project_id: P1,
            draft_id: String(payload.draft_id),
            revision: 2,
            text: payload.draft_id === DRAFT_A ? draftASource : draftBSource,
          }),
      },
      commands: {
        SaveWorkflowDraft: () => Promise.reject(rpcError("RevisionConflict", "Conflit révision")),
        CreateWorkflowDraft: (cmd) =>
          rejectImportCreate ? Promise.reject(rpcError("Rejected", "Import refusé")) : receipt(cmd),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={P1}
        onNavigateRuns={vi.fn()}
        initialSnapshot={{
          draftId: DRAFT_A,
          draftRevision: 1,
          draftSource: makeSimpleWorkflowJson("Brouillon A modifié", "wf.a"),
          workflowId: "wf.a",
          expectedPrevVersion: 0,
          dirty: true,
          stage: "graph",
          intent: "",
          intentSource: null,
        }}
      />,
    );

    // AUI-4589 + AUI-4597 : import JSON sur brouillon dirty ouvre un alertdialog modal, focalise Annuler et conserve la source en cas d’annulation ou de refus serveur.
    await user.click(screen.getByTestId("workflow-import-json-toggle"));
    fireEvent.change(screen.getByTestId("workflow-import-textarea"), {
      target: { value: makeSimpleWorkflowJson("Importé C", "wf.import") },
    });
    await user.click(screen.getByTestId("workflow-import-submit"));
    const importDialog = await screen.findByTestId("workflow-import-replace-confirm");
    expect(importDialog).toHaveAttribute("role", "alertdialog");
    await waitFor(() => {
      expect(within(importDialog).getByRole("button", { name: "Annuler" })).toHaveFocus();
    });
    await user.click(within(importDialog).getByRole("button", { name: "Annuler" }));
    expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon A modifié");

    // Si confirmé mais CreateWorkflowDraft échoue -> brouillon local précédent intact.
    await user.click(screen.getByTestId("workflow-import-json-toggle"));
    fireEvent.change(screen.getByTestId("workflow-import-textarea"), {
      target: { value: makeSimpleWorkflowJson("Importé C", "wf.import") },
    });
    await user.click(screen.getByTestId("workflow-import-submit"));
    const importDialog2 = await screen.findByTestId("workflow-import-replace-confirm");
    await user.click(
      within(importDialog2).getByRole("button", { name: "Importer sans enregistrer" }),
    );
    await waitFor(() => {
      expect(screen.getByText(/votre brouillon local précédent est conservé/i)).toBeVisible();
    });
    expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon A modifié");
    rejectImportCreate = false;

    // AUI-4590 : conflit sur A -> relire A -> ouvrir B -> modifier B -> « Revenir au brouillon en conflit » ouvre workflow-switch-draft-confirm.
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    await user.click(screen.getByRole("button", { name: "Sauvegarder brouillon" }));
    expect(await screen.findByTestId("workflow-draft-conflict-panel")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Relire la version enregistrée" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon A");
    });
    const draftPicker = screen.getByRole("combobox", { name: "Ouvrir un brouillon enregistré" });
    await user.clear(draftPicker);
    await user.type(draftPicker, "wf.b");
    await user.click(await screen.findByRole("option", { name: /Wf b/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon B");
    });
    fireEvent.change(screen.getByLabelText("Titre du workflow"), {
      target: { value: "Brouillon B modifié" },
    });
    await user.click(screen.getByRole("button", { name: "Revenir au brouillon en conflit" }));
    const switchDialog = await screen.findByTestId("workflow-switch-draft-confirm");
    expect(switchDialog).toHaveAttribute("role", "alertdialog");
    await user.click(within(switchDialog).getByRole("button", { name: "Annuler" }));
    expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon B modifié");
    expect(screen.getByRole("button", { name: "Revenir au brouillon en conflit" })).toBeVisible();
  });

  it("AUI-4591, AUI-4592, AUI-4595, AUI-4596 : WorkflowDraftsSection isole les fixtures par brouillon, marque la simulation périmée, garde la relance ?draft et décode chaque page une fois", async () => {
    const user = userEvent.setup();
    let urlDraftCalls = 0;
    let simQueryCount = 0;
    const simDeferred1 = createDeferred<QueryResponse>();
    const simDeferred2 = createDeferred<QueryResponse>();
    const loopA = makeLoopWorkflowJson("Boucle A", "wf.loop.a");
    const loopB = makeLoopWorkflowJson("Boucle B", "wf.loop.b");
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) => {
          if (payload.visibility === "draft") {
            return ok({
              items: [
                {
                  workflow_id: "wf.loop.a",
                  workflow_version_id: DRAFT_A,
                  version: 1,
                  status: "draft",
                },
                {
                  workflow_id: "wf.loop.b",
                  workflow_version_id: DRAFT_B,
                  version: 1,
                  status: "draft",
                },
              ],
            });
          }
          if (!payload.opaque_cursor) {
            return ok({
              items: [
                {
                  workflow_id: "wf.p1",
                  workflow_version_id: VER_1,
                  version: 1,
                  status: "published",
                },
              ],
              next_cursor: "cur-2",
            });
          }
          if (payload.opaque_cursor === "cur-2") {
            return ok({
              items: [
                {
                  workflow_id: "wf.p2",
                  workflow_version_id: "60000000-0000-4000-8000-000000000202",
                  version: 1,
                  status: "published",
                },
              ],
              next_cursor: null,
            });
          }
          return ok({ items: [], next_cursor: null });
        },
        ListRuns: ok({ items: [], next_cursor: null }),
        SearchRoles: ok({ items: [] }),
        GetWorkflowDraft: ({ payload }) => {
          if (payload.draft_id === DRAFT_A) {
            urlDraftCalls += 1;
            if (urlDraftCalls === 1) {
              return Promise.reject(rpcError("Unavailable", "Timeout lecture brouillon"));
            }
            return ok({ project_id: P1, draft_id: DRAFT_A, revision: 1, text: loopA });
          }
          return ok({ project_id: P1, draft_id: DRAFT_B, revision: 1, text: loopB });
        },
        GetWorkflowValidation: ({ payload }) =>
          ok({
            project_id: P1,
            draft_id: DRAFT_A,
            draft_revision: 1,
            validation_report_id: String(payload.validation_report_id),
            status: "valid",
            normalized_digest: DIGEST_1,
            diagnostics: [],
          }),
        GetWorkflowSimulation: () => {
          simQueryCount += 1;
          return simQueryCount === 1 ? simDeferred1.promise : simDeferred2.promise;
        },
      },
      commands: {
        ValidateWorkflowDraft: (cmd) =>
          receipt(cmd, "completed", { result_ref: `workflow-validation:${VAL_1}` }),
        SimulateWorkflow: (cmd) =>
          receipt(cmd, "completed", { result_ref: `workflow-simulation:${SIM_1}` }),
      },
    });

    // AUI-4595 : ?draft=<uuid> en erreur conserve ?draft dans l’URL et propose « Réessayer la lecture ».
    window.history.replaceState(null, "", `/?draft=${DRAFT_A}&draftProject=${P1}`);
    render(<WorkflowDraftsSection transport={transport} projectId={P1} onNavigateRuns={vi.fn()} />);
    const errBox = await screen.findByTestId("workflow-url-draft-error");
    expect(window.location.search).toContain(DRAFT_A);
    await user.click(within(errBox).getByRole("button", { name: "Réessayer la lecture" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Boucle A");
    });
    // AUI-4596 : les 2 pages publiées sont chargées.
    expect(await screen.findByText(/Wf p2 · v1/i)).toBeVisible();

    // AUI-4592 : simuler puis modifier la fixture -> simulation marquée périmée ; éditer en vol écarte la réponse tardive.
    await user.click(
      screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
    );
    await user.click(screen.getByRole("button", { name: "Valider brouillon" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Simuler (fixtures)" })).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Préremplir 1 élément" }));
    await user.click(screen.getByRole("button", { name: "Simuler (fixtures)" }));
    await waitFor(() => {
      expect(simQueryCount).toBe(1);
    });
    await act(async () => {
      simDeferred1.resolve(
        ok({
          simulation_id: SIM_1,
          result_status: "completed",
          explored_paths_count: 1,
          trace: { completion_satisfied: true, steps: [{ node_id: "root" }] },
        }),
      );
      await Promise.resolve();
    });
    expect(await screen.findByTestId("workflow-simulation-summary")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Tableau vide []" }));
    expect(await screen.findByTestId("workflow-simulation-stale-warning")).toBeVisible();
    expect(screen.getByTestId("workflow-simulation-summary")).toHaveAttribute("data-stale", "true");

    // 2e simulation dont la fixture est modifiée pendant la requête en vol -> la réponse tardive est écartée.
    await user.click(screen.getByRole("button", { name: "Simuler (fixtures)" }));
    await waitFor(() => {
      expect(simQueryCount).toBe(2);
    });
    await user.click(screen.getByRole("button", { name: "Préremplir 1 élément" }));
    await act(async () => {
      simDeferred2.resolve(
        ok({
          simulation_id: SIM_1,
          result_status: "completed",
          explored_paths_count: 9,
          trace: { completion_satisfied: true, steps: [{ node_id: "root" }] },
        }),
      );
      await Promise.resolve();
    });
    // La réponse tardive dont les fixtures ont changé en vol est écartée (aucun faux succès affiché).
    expect(screen.queryByTestId("workflow-simulation-summary")).toBeNull();
    expect(screen.queryByText(/9 chemins/i)).not.toBeInTheDocument();

    // AUI-4591 : basculer vers Boucle B ne reprend PAS la fixture configurée pour Boucle A sur le même chemin /input/items.
    const picker = screen.getByRole("combobox", { name: "Ouvrir un brouillon enregistré" });
    await user.clear(picker);
    await user.type(picker, "wf.loop.b");
    await user.click(await screen.findByRole("option", { name: /Wf loop b/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Boucle B");
    });
    await user.click(
      screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
    );
    expect(screen.getByTestId("workflow-sim-loop-fixtures")).toHaveTextContent(
      /Collection absente/i,
    );
  });

  it("AUI-4593, AUI-4594, AUI-4598 : WorkflowDraftsSection affiche les erreurs ListRuns sans vider la liste, déverrouille sur reçu définitif et ferme un graphe hors première tranche", async () => {
    const user = userEvent.setup();
    let listRunsFirstPageCalls = 0;
    let receiptState = "pending";
    const manyPublished = Array.from({ length: 65 }, (_, i) => ({
      workflow_id: `wf.item.${String(i + 1)}`,
      workflow_version_id: `60000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      version: 1,
      status: "published",
    }));
    const target65 = manyPublished[64]?.workflow_version_id ?? VER_1;

    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) =>
          ok({ items: payload.visibility === "draft" ? [] : manyPublished }),
        ListRuns: ({ payload }) => {
          if (payload.opaque_cursor === "next-runs") {
            return Promise.reject(rpcError("Unavailable", "Erreur page 2"));
          }
          listRunsFirstPageCalls += 1;
          if (listRunsFirstPageCalls === 1) {
            return ok({
              items: [
                {
                  run_id: RUN_1,
                  workflow_id: "wf.alpha",
                  workflow_version_id: VER_1,
                  state: "running",
                  revision: 2,
                },
              ],
              next_cursor: "next-runs",
            });
          }
          if (listRunsFirstPageCalls === 2) {
            return Promise.reject(rpcError("Unavailable", "Panique lecture runs"));
          }
          return ok({
            items: [
              {
                run_id: RUN_1,
                workflow_id: "wf.alpha",
                workflow_version_id: VER_1,
                state: "running",
                revision: 2,
              },
            ],
            next_cursor: null,
          });
        },
        GetRun: ok({ run_id: RUN_1, state: "running", revision: 2 }),
        SearchRoles: ok({ items: [] }),
        GetWorkflowVersion: ok({
          workflow_version_id: target65,
          definition: parseWorkflowSource(makeSimpleWorkflowJson("Version 65", "wf.item.65")),
        }),
        GetCommandReceipt: ({ payload }) =>
          ok({
            authority_generation: "00000000-0000-4000-8000-000000000099",
            lineage_status: "current",
            provenance_ref: null,
            receipt: {
              command_id: String(payload.command_id),
              aggregate_id: RUN_1,
              state: receiptState,
            },
          }),
      },
      commands: {
        PauseRun: () =>
          Promise.reject(
            rpcError("OutcomeUnknown", "Issue incertaine PauseRun", {
              retry_class: "after_reconciliation",
            }),
          ),
      },
    });

    // AUI-4598 : la 65e version ouverte par URL dispose d’une barre avec Fermer le graphe + Afficher dans la liste.
    window.history.replaceState(null, "", `/?workflowVersion=${target65}`);
    render(<WorkflowDraftsSection transport={transport} projectId={P1} onNavigateRuns={vi.fn()} />);
    const graphBar = await screen.findByTestId("workflow-published-graph-bar");
    expect(within(graphBar).getByTestId("workflow-published-reveal-row")).toBeVisible();
    await user.click(within(graphBar).getByTestId("workflow-published-close-graph"));
    expect(graphBar.parentElement).toHaveAttribute("hidden");

    // AUI-4593 : erreur loadMoreRuns visible + erreur ListRuns ne vide pas la liste chargée.
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    await user.click(await screen.findByRole("button", { name: "Charger plus d’exécutions" }));
    expect(await screen.findByTestId("workflow-drafts-runs-loadmore-error")).toHaveTextContent(
      /Erreur page 2/i,
    );

    // Sélectionner RUN_1 et déclencher PauseRun -> OutcomeUnknown.
    const runPicker = screen.getByRole("combobox", { name: "Exécution à contrôler" });
    await user.type(runPicker, "alpha");
    await user.click(await screen.findByRole("option", { name: /Wf alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Mettre en pause" }));
    expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();

    // AUI-4594 : reçu non concluant garde le verrou ; reçu définitif (rejected) déverrouille et relit ListRuns.
    await user.click(await screen.findByRole("button", { name: "Inspecter le reçu" }));
    expect(await screen.findByTestId("workflow-drafts-receipt-inconclusive")).toBeVisible();
    expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();

    receiptState = "rejected";
    await user.click(screen.getByRole("button", { name: "Inspecter le reçu" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeEnabled();
    });
    // La 2e lecture ListRuns a échoué tout en préservant la liste et en affichant workflow-drafts-runs-error.
    expect(await screen.findByTestId("workflow-drafts-runs-error")).toBeVisible();
  });

  it("AUI-3840, AUI-4572, AUI-4573, AUI-4579 : AutomationDataTools guide le format UUID/révision, débloque la reprise après import, protège l’annulation CSV et vide le résumé de révision modifié", async () => {
    const user = userEvent.setup();
    const REV_1 = "dr-111111111111111111111111";
    const REV_2 = "dr-222222222222222222222222";
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ok({
          items: [{ automation_id: "auto.csv", version: 1, status: "published", mode: "replay" }],
        }),
        GetProject: ok({ project_id: P1, name: "Atlas", sources: [], repositories: [] }),
        GetAutomationVersion: ok({
          automation_version_id: VER_1,
          content_hash: DIGEST_1,
          modes: [{ automation_mode: "replay", workflow_version_id: RUN_2 }],
        }),
        GetWorkflowVersion: ok({
          workflow_version_id: RUN_2,
          content_hash: DIGEST_1,
          definition: parseWorkflowSource(makeSimpleWorkflowJson()),
        }),
        GetAutomationDataRevision: ({ payload }) =>
          ok({
            data_revision_id: String(payload.data_revision_id),
            row_count: payload.data_revision_id === REV_2 ? 4 : 2,
            source_binding_id: "src:csv",
            schema_hash: DIGEST_1,
            parser_profile_hash: DIGEST_1,
            content_hash: DIGEST_1,
            validation_report_id: VAL_1,
            validation_report: {
              schema_version: 1,
              content_hash: DIGEST_1,
              evaluation_report_id: VAL_1,
              subject_kind: "automation_data_revision",
              subject_id: String(payload.data_revision_id),
              result: "valid",
              judge_policy: "deterministic.csv.v1",
              validated_binding: {
                schema_version: 1,
                automation_version_id: VER_1,
                automation_mode: "replay",
                model_policy: "forbidden",
              },
            },
          }),
      },
      commands: {
        ImportAutomationData: (cmd) =>
          receipt(cmd, "completed", { result_ref: `automation-data:${REV_1}` }),
      },
    });

    render(
      <AutomationDataTools
        transport={transport}
        projectId={P1}
        setAutomationId={vi.fn()}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    // AUI-4573 : retirer une ligne CSV puis remplacer le texte par de nouvelles colonnes efface la bannière d’annulation.
    const csvArea = screen.getByTestId("automation-data-tools-input-item-l2109");
    fireEvent.change(csvArea, { target: { value: "id,qty,currency\na1,2,EUR\na2,3,EUR" } });
    await user.click(screen.getByRole("button", { name: "Retirer la ligne 1" }));
    expect(screen.getByTestId("csv-row-undo-banner")).toBeVisible();
    fireEvent.change(csvArea, { target: { value: "id,qty,currency\nb1,5,USD" } });
    expect(screen.queryByTestId("csv-row-undo-banner")).toBeNull();

    // AUI-4572 : enregistrer l’import CSV met à jour pristineEditor -> reprise d’une révision scellée se débloque ensuite.
    await user.click(screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"));
    expect(await screen.findByTestId("csv-revision-summary")).toHaveTextContent("2 lignes");

    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Version à examiner/i }),
    );
    await user.click(await screen.findByRole("option", { name: /Auto csv/i }));
    await user.click(screen.getByText("Reprendre une révision CSV enregistrée"));
    fireEvent.change(screen.getByLabelText("Référence de révision CSV enregistrée"), {
      target: { value: REV_1 },
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("automation-data-tools-btn-relecture-de-la-revision"),
      ).toBeEnabled();
    });
    await user.click(screen.getByTestId("automation-data-tools-btn-relecture-de-la-revision"));
    expect(await screen.findByTestId("csv-restored-revision")).toBeVisible();

    // AUI-4579 : remplacer manuellement data_revision_id vide le résumé antérieur et propose Relire cette révision.
    await user.click(screen.getByText(/Options avancées schéma/i));
    fireEvent.change(screen.getByLabelText(/Révision de données active/i), {
      target: { value: REV_2 },
    });
    expect(screen.queryByTestId("csv-revision-summary")).toBeNull();
    await user.click(await screen.findByTestId("csv-revision-reload-button"));
    expect(await screen.findByTestId("csv-revision-summary")).toHaveTextContent("4 lignes");

    // AUI-3840 : champs invalides d’étape humaine affichent des erreurs distinctes UUID vs révision.
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    fireEvent.change(screen.getByLabelText("Identifiant de l’étape à accepter"), {
      target: { value: "pas-un-uuid" },
    });
    expect(screen.getByTestId("step-id-format-hint")).toHaveTextContent(/Format UUID requis/i);
    expect(screen.getByTestId("accept-step-requirements-hint")).toHaveTextContent(/UUID valide/i);
    fireEvent.change(screen.getByLabelText("Identifiant de l’étape à accepter"), {
      target: { value: STEP_1 },
    });
    fireEvent.change(screen.getByLabelText("Révision de l’étape"), { target: { value: "0" } });
    expect(screen.getByTestId("step-revision-format-hint")).toHaveTextContent(/entier positif/i);
    fireEvent.change(screen.getByLabelText("Révision de l’étape"), { target: { value: "2" } });
    expect(screen.getByRole("button", { name: "Reprendre après étape humaine" })).toBeEnabled();
  });

  it("AUI-4574, AUI-4575, AUI-4576, AUI-4580 : AutomationDataTools applique les plafonds 10 000 lignes et 10 Mio UTF-8, distingue cible proposée vs confirmée et protège la lecture seule", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ok({ items: [] }),
        GetProject: ok({ project_id: P1, name: "Atlas", sources: [], repositories: [] }),
        GetAutomationDraft: ok({
          project_id: P1,
          draft_id: DRAFT_A,
          entry_id: "auto.eval",
          revision: 1,
          state: "draft",
        }),
      },
    });

    const opView = render(
      <AutomationDataTools
        transport={transport}
        projectId={P1}
        setAutomationId={vi.fn()}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );

    // AUI-4574 : champ max_rows vidé et schéma sans max_rows -> 10 000 lignes conforme, 10 001 lignes rejeté.
    fireEvent.change(screen.getByLabelText("Nombre maximal de lignes"), { target: { value: "" } });
    const csvArea = screen.getByTestId("automation-data-tools-input-item-l2109");
    const rows10000 = Array.from({ length: 10_000 }, (_, i) => `r${String(i)},1,EUR`).join("\n");
    fireEvent.change(csvArea, { target: { value: `id,qty,currency\n${rows10000}` } });
    expect(screen.getByText(/Tableau CSV conforme \(10000 ligne/i)).toBeVisible();
    fireEvent.change(csvArea, {
      target: { value: `id,qty,currency\n${rows10000}\nr10000,1,EUR` },
    });
    expect(screen.getByTestId("csv-validation-issues")).toBeVisible();
    expect(
      screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"),
    ).toBeDisabled();

    // AUI-4575 : CSV valide de 1 ligne dépassant 10 Mio UTF-8 (multioctets) -> bloqué avec size_bytes.
    await user.click(screen.getByText(/Options avancées schéma/i));
    fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/i), {
      target: {
        value: JSON.stringify({
          columns: [
            { name: "id", column_type: "identifier_string", required: true, unique: true },
            { name: "note", column_type: "text", required: false, unique: false },
          ],
        }),
      },
    });
    const oversizedUtf8 = `id,note\nr1,${"é".repeat(5_242_881)}`;
    fireEvent.change(csvArea, { target: { value: oversizedUtf8 } });
    expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent(/size_bytes/);
    expect(
      screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor"),
    ).toBeDisabled();

    // AUI-4576 : cible réelle affiche « Cible proposée » avant coche puis « Cible confirmée » après coche.
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    fireEvent.change(screen.getByLabelText("Identifiant UUID du brouillon"), {
      target: { value: DRAFT_A },
    });
    await user.selectOptions(screen.getByLabelText(/Cible d.évaluation/i), "live");
    const warn = await screen.findByTestId("real-target-eval-warning");
    expect(warn).toHaveTextContent(/Cible proposée \(confirmation requise\)/i);
    expect(warn).not.toHaveTextContent(/Cible confirmée/i);
    await user.click(
      screen.getByRole("checkbox", { name: /Confirmer l.évaluation sur cible réelle/i }),
    );
    expect(warn).toHaveTextContent(/Cible confirmée pour cette tentative/i);
    opView.unmount();

    // AUI-4580 : en lecture seule, la case de confirmation est absente et le rôle opérateur est explicité.
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession({ read_only: true }),
        })}
      >
        <AutomationDataTools
          transport={transport}
          projectId={P1}
          setAutomationId={vi.fn()}
          template="template.reconcile-csv"
          goal="CSV"
          parameters={{}}
          modelPolicy="forbidden"
        />
      </RuntimeContext.Provider>,
    );
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    fireEvent.change(screen.getByLabelText("Identifiant UUID du brouillon"), {
      target: { value: DRAFT_A },
    });
    await user.selectOptions(screen.getByLabelText(/Cible d.évaluation/i), "test_service");
    expect(await screen.findByTestId("real-target-readonly-note")).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /Confirmer/i })).toBeNull();
  });

  it("AUI-4577, AUI-4578, AUI-4571 : AutomationDataTools exige validation et évaluation avant publication, bloque la création avec reçu si rapprochement partiel et GuidedTemplatePicker verrouille la lecture seule", async () => {
    const user = userEvent.setup();
    let draftMode: "no_receipt" | "unvalidated" | "validated_no_eval" | "ready" = "no_receipt";
    const transport = new FixtureTransport({
      queries: {
        SearchAutomations: ok({ items: [] }),
        GetProject: ok({ project_id: P1, name: "Atlas", sources: [], repositories: [] }),
        GetAutomationDraft: () =>
          ok({
            project_id: P1,
            draft_id: DRAFT_A,
            entry_id: "auto.pub",
            revision: 2,
            state:
              draftMode === "validated_no_eval" || draftMode === "ready" ? "validated" : "draft",
            discovery_receipt_id: draftMode === "no_receipt" ? null : "disc-1",
            validation_report_id:
              draftMode === "validated_no_eval" || draftMode === "ready" ? VAL_1 : null,
            evaluation_status: draftMode === "ready" ? "passed" : null,
          }),
        GetAutomationEvaluation: ok({
          evaluation_id: EVAL_1,
          state: "passed",
          target_category: "fixture",
          model_dispatch_count: 0,
          model_denied_attempt_count: 0,
          limitations: [],
        }),
      },
      commands: {
        EvaluateAutomationDraft: (cmd) =>
          receipt(cmd, "completed", { result_ref: `automation-evaluation:${EVAL_1}` }),
      },
    });

    const view = render(
      <AutomationDataTools
        transport={transport}
        projectId={P1}
        setAutomationId={vi.fn()}
        template="template.reconcile-csv"
        goal="CSV"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );
    await user.click(screen.getByText("Brouillon, publication et références avancées"));
    await user.click(screen.getByText("Saisir un identifiant technique (UUID) de brouillon"));
    const draftField = screen.getByLabelText("Identifiant UUID du brouillon");
    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    expect(await screen.findByTestId("draft-discovery-status")).toBeVisible();

    // AUI-4578 : source gauche seule désactive « Créer un brouillon avec ce reçu de découverte » ET « Créer brouillon d'automatisation ».
    fireEvent.change(screen.getByLabelText(/obligatoire pour publier/i), {
      target: { value: "disc-99" },
    });
    fireEvent.change(screen.getByLabelText("Source CSV gauche"), { target: { value: "g.csv" } });
    expect(
      screen.getByRole("button", { name: "Créer un brouillon avec ce reçu de découverte" }),
    ).toBeDisabled();
    expect(screen.getByTestId("receipt-create-partial-reconcile-note")).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer brouillon d'automatisation" })).toBeDisabled();

    // AUI-4577 : sans validation ni évaluation -> Publier désactivé ; avec validation + évaluation réussie -> Publier activé.
    draftMode = "unvalidated";
    fireEvent.change(draftField, { target: { value: "" } });
    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    await waitFor(() => {
      expect(screen.getByTestId("publish-prerequisites-hint")).toHaveTextContent(
        /validation du brouillon/i,
      );
    });
    expect(screen.getByRole("button", { name: "Publier la version" })).toBeDisabled();

    draftMode = "validated_no_eval";
    fireEvent.change(draftField, { target: { value: "" } });
    fireEvent.change(draftField, { target: { value: DRAFT_A } });
    await waitFor(() => {
      expect(screen.getByTestId("publish-prerequisites-hint")).toHaveTextContent(
        /évaluation réussie/i,
      );
    });
    expect(screen.getByRole("button", { name: "Publier la version" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Lancer la simulation sans effet" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Publier la version" })).toBeEnabled();
    });
    view.unmount();

    // AUI-4571 : GuidedTemplatePicker en readOnly garde la recherche active mais désactive les changements de sélection.
    const onSelect = vi.fn();
    const onSearch = vi.fn();
    render(
      <GuidedTemplatePicker
        reading={{
          state: "ready",
          data: baseTemplates().map((t) => ({
            id: t.template_id,
            version: t.version,
            status: "ready",
            label: t.label,
            summary: t.summary,
            mode: t.mode,
            recommended: t.recommended,
            prerequisites: t.prerequisites,
            requiredSources: t.required_sources,
          })),
        }}
        selectedId="template.reconcile-csv"
        templateSearch="Triage"
        onSearch={onSearch}
        onSelect={onSelect}
        onRetry={vi.fn()}
        readOnly
      />,
    );
    expect(screen.getByTestId("guided-template-readonly-note")).toBeVisible();
    expect(screen.getByRole("searchbox", { name: /Rechercher un gabarit/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Choisir « Triage supervisé »/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retirer la sélection hors filtre" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choisir Triage supervisé" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Effacer le filtre" }));
    expect(onSearch).toHaveBeenCalledWith("");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("AUI-3843, AUI-3844, AUI-4584, AUI-4585 : AutomationsSpace pagine les profils au-delà de 50, distingue les erreurs par portée, relit les profils à l’actualisation et bloque un profil retiré", async () => {
    const user = userEvent.setup();
    let failPersonalProfiles = true;
    const page1Profiles = Array.from({ length: 50 }, (_, idx) =>
      makeProfileRow({
        id: `p-${String(idx + 1)}`,
        providerKind: "openai",
        model: `model-${String(idx + 1)}`,
      }),
    );
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: ok(baseTemplates()),
        GetProject: ok({ project_id: P1, name: "Atlas", sources: [] }),
        ListProviderProfiles: ({ project_id, payload }) => {
          if (project_id === null && failPersonalProfiles) {
            return Promise.reject(rpcError("Unavailable", "Panne portée personnelle"));
          }
          if (project_id === P1) {
            if (!payload.after_profile_id) {
              return ok({ profiles: page1Profiles, next_after_profile_id: "p-50" });
            }
            return ok({
              profiles: [
                makeProfileRow({
                  id: "p-51",
                  providerKind: "openai",
                  model: "model-51-page2",
                }),
                makeProfileRow({
                  id: "p-revoked",
                  providerKind: "openai",
                  model: "model-revoked",
                  subjectStatus: "revoked",
                }),
              ],
              next_after_profile_id: null,
            });
          }
          return ok({ profiles: [], next_after_profile_id: null });
        },
        GetGuidedSetupDraft: ok({
          draft_id: DRAFT_A,
          revision: 1,
          state: "draft",
          template_id: "template.supervised-triage",
          name: "Triage",
          goal: "Trier",
          completion_criteria: ["ok"],
          sources: [],
          parameters: {},
          mode: "supervised",
          model_policy: "allowed_bounded",
          provider_profile_ref: "p-revoked@1",
        }),
        GetGuidedSetupValidation: () => Promise.reject(rpcError("NotFound", "none")),
      },
      commands: {
        SaveGuidedSetupDraft: (cmd) => receipt(cmd),
      },
    });

    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_A}&autoStep=3`);
    render(<AutomationsSpace transport={transport} projectId={P1} />);

    // AUI-3843 & AUI-4584 : panne partielle signalée avec Réessayer + bouton renommé Actualiser les gabarits.
    expect(await screen.findByTestId("guided-profiles-error")).toHaveTextContent(
      /Panne portée personnelle/i,
    );
    expect(screen.getByRole("button", { name: "Actualiser les gabarits" })).toBeVisible();

    // AUI-4585 : le profil révoqué suspend la validation.
    expect(screen.getByRole("button", { name: "Valider" })).toBeDisabled();
    expect(screen.getByText(/Remplacez le profil fournisseur retiré/i)).toBeVisible();

    // AUI-4584 : Actualiser les gabarits relit aussi les profils et résout l’erreur ; AUI-3844 : le 51e profil (page 2) est présent.
    failPersonalProfiles = false;
    await user.click(screen.getByRole("button", { name: "Actualiser les gabarits" }));
    await waitFor(() => {
      expect(screen.queryByTestId("guided-profiles-error")).toBeNull();
    });
    await user.click(
      await screen.findByRole("button", { name: /Afficher les choix pour Profil fournisseur/i }),
    );
    expect(await screen.findByRole("option", { name: /model-51-page2/i })).toBeVisible();
  });

  it("AUI-4581, AUI-4582, AUI-4583, AUI-4588 : AutomationsSpace confirme le rechargement après succès, verrouille les champs en cours de reprise, confirme Nouvelle préparation et ouvre ?autoDraft appliqué", async () => {
    const user = userEvent.setup();
    const initialDraftDeferred = createDeferred<QueryResponse>();
    let draftCall = 0;

    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: ok(baseTemplates()),
        GetGuidedSetupDraft: () => {
          draftCall += 1;
          if (draftCall === 1) {
            return initialDraftDeferred.promise;
          }
          if (draftCall === 2) {
            return Promise.reject(rpcError("Unavailable", "Lecture refusée"));
          }
          return ok({
            draft_id: DRAFT_A,
            revision: 1,
            state: "draft",
            template_id: "template.reconcile-csv",
            name: "Serveur",
            goal: "Objectif serveur",
            completion_criteria: ["ok"],
            sources: [],
            parameters: {},
            model_policy: "forbidden",
          });
        },
        GetGuidedSetupValidation: () => Promise.reject(rpcError("NotFound", "none")),
      },
      commands: {
        SaveGuidedSetupDraft: (cmd) => receipt(cmd),
      },
    });

    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_A}`);
    const v1 = render(<AutomationsSpace transport={transport} projectId={P1} />);

    // AUI-4582 : pendant le chargement initial, le fieldset est désactivé.
    expect(await screen.findByTestId("guided-resume-loading")).toBeVisible();
    const fieldset = screen.getByRole("group", { name: /Préparation guidée étape/i });
    expect(fieldset).toBeDisabled();

    await act(async () => {
      initialDraftDeferred.resolve(
        ok({
          draft_id: DRAFT_A,
          revision: 1,
          state: "draft",
          template_id: "template.reconcile-csv",
          name: "Serveur",
          goal: "Objectif serveur",
          completion_criteria: ["ok"],
          sources: [],
          parameters: {},
          model_policy: "forbidden",
        }),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(fieldset).not.toBeDisabled();
    });

    // Modifier localement -> AUI-4583 : Nouvelle préparation demande confirmation (3 issues).
    fireEvent.change(screen.getByLabelText("Nom du brouillon (optionnel)"), {
      target: { value: "Édition locale" },
    });
    await user.click(screen.getByRole("button", { name: "Nouvelle préparation" }));
    const newDraftDialog = await screen.findByTestId("guided-new-draft-confirm-dialog");
    expect(
      within(newDraftDialog).getByRole("button", { name: "Enregistrer puis nouvelle préparation" }),
    ).toBeVisible();
    expect(
      within(newDraftDialog).getByRole("button", {
        name: "Abandonner et créer une nouvelle préparation",
      }),
    ).toBeVisible();
    await user.click(within(newDraftDialog).getByRole("button", { name: "Annuler" }));
    expect(screen.getByLabelText("Nom du brouillon (optionnel)")).toHaveValue("Édition locale");

    // AUI-4581 : rechargement qui échoue ne montre PAS « Version enregistrée rechargée » et conserve l’édition locale.
    await user.click(screen.getByRole("button", { name: "Recharger la version enregistrée" }));
    await user.click(screen.getByRole("button", { name: "Confirmer le rechargement" }));
    expect(await screen.findByTestId("guided-resume-error")).toBeVisible();
    expect(screen.queryByTestId("guided-local-edits-undo")).toBeNull();
    expect(screen.getByLabelText("Nom du brouillon (optionnel)")).toHaveValue("Édition locale");
    v1.unmount();

    // AUI-4588 : ?autoDraft=<uuid> déjà applied affiche le récapitulatif étape 5 au lieu du formulaire neuf.
    const appliedTransport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: ok(baseTemplates()),
        GetGuidedSetupDraft: ok({
          draft_id: DRAFT_B,
          revision: 3,
          state: "applied",
          template_id: "template.reconcile-csv",
          name: "Déjà appliquée",
          goal: "Objectif appliqué",
          completion_criteria: ["ok"],
          sources: ["a.csv"],
          parameters: {},
          model_policy: "forbidden",
        }),
        GetGuidedSetupValidation: () => Promise.reject(rpcError("NotFound", "none")),
      },
    });
    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_B}`);
    render(<AutomationsSpace transport={appliedTransport} projectId={P1} />);
    expect(
      await screen.findByRole("heading", { name: "Récapitulatif de la préparation" }),
    ).toBeVisible();
    expect(screen.getByText(/déjà été appliquée/i)).toBeVisible();
  });

  it("AUI-4586, AUI-4587, AUI-4639 : AutomationsSpace protège l’aperçu contre les éditions locales, évite le doublon d’effets/incertitudes et reflète l’indisponibilité des modèles", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: ok(baseTemplates()),
        GetGuidedSetupDraft: ok({
          draft_id: DRAFT_A,
          revision: 1,
          state: "draft",
          template_id: "template.reconcile-csv",
          name: "Prépa",
          goal: "Objectif enregistré",
          completion_criteria: ["ok"],
          sources: ["ventes.csv"],
          parameters: {},
          model_policy: "forbidden",
        }),
        GetGuidedSetupValidation: ok({
          validation_id: VAL_1,
          draft_id: DRAFT_A,
          draft_revision: 1,
          status: "valid",
          diagnostics: [],
          missing_prerequisites: [],
        }),
        GetSetupPreview: ok({
          draft_id: DRAFT_A,
          draft_revision: 1,
          template_id: "template.reconcile-csv",
          preview_digest: DIGEST_1,
          goal: "Objectif enregistré",
          planned_effects: ["Effet unique prévu"],
          uncertainties: ["Incertitude unique"],
          selected_sources: ["ventes.csv"],
          steps: ["Comparer"],
        }),
      },
    });

    // AUI-4587 : à l’étape 4 avec aperçu prêt, effets et incertitudes n’apparaissent qu’UNE seule fois.
    window.history.replaceState(null, "", `/?autoDraft=${DRAFT_A}&autoStep=4`);
    const v1 = render(<AutomationsSpace transport={transport} projectId={P1} />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Prévisualiser" })).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Prévisualiser" }));
    expect(await screen.findAllByText("Effet unique prévu")).toHaveLength(1);
    expect(screen.getAllByText(/Incertitude unique/)).toHaveLength(1);

    // AUI-4586 & AUI-1156 : modifier l’objectif verrouille immédiatement l’étape 4 (Aperçu) tant que non réenregistré/validé.
    await user.click(screen.getByRole("button", { name: /Étape 1/i }));
    fireEvent.change(screen.getByTestId("automations-input-item-l2584"), {
      target: { value: "Objectif local non enregistré" },
    });
    expect(screen.getByRole("button", { name: /Étape 4/i })).toBeDisabled();
    v1.unmount();

    // AUI-4639 : WorkflowStartChoices reflète error (relance), loading (désactivé), empty (désactivé), ready (actif).
    const onRetry = vi.fn();
    const { rerender } = render(
      <WorkflowStartChoices
        onIntent={vi.fn()}
        onTemplate={vi.fn()}
        templateStatus="error"
        onRetryTemplates={onRetry}
      />,
    );
    const tplCard = screen.getByTestId("workflow-start-template");
    expect(tplCard).toHaveTextContent(/indisponibles/i);
    await user.click(tplCard);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <WorkflowStartChoices onIntent={vi.fn()} onTemplate={vi.fn()} templateStatus="loading" />,
    );
    expect(screen.getByTestId("workflow-start-template")).toBeDisabled();
    rerender(
      <WorkflowStartChoices onIntent={vi.fn()} onTemplate={vi.fn()} templateStatus="empty" />,
    );
    expect(screen.getByTestId("workflow-start-template")).toBeDisabled();
  });

  it("AUI-3122, AUI-4764, AUI-4765 : AutomationsSpace nomme le champ Objectif de l’automatisation en zone multiligne et met en avant le parcours actif", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListGuidedTemplates: ok(baseTemplates()),
      },
    });
    render(<AutomationsSpace transport={transport} projectId={P1} onDescribeWorkflow={vi.fn()} />);

    // AUI-3122 & AUI-4764 : libellé français « Objectif de l’automatisation » sans « setup » et balise <textarea> multiligne.
    const goalField = await screen.findByTestId("automations-input-item-l2584");
    expect(goalField.tagName).toBe("TEXTAREA");
    expect(screen.queryByLabelText(/setup/i)).toBeNull();

    // AUI-4765 : dans AutomationsSpace, la carte parcours par modèle est active (workflow-start-primary + aria-current="location") et la description libre reste neutre.
    await waitFor(() => {
      expect(screen.getByTestId("workflow-start-template")).toHaveClass("workflow-start-primary");
    });
    expect(screen.getByTestId("workflow-start-template")).toHaveAttribute(
      "aria-current",
      "location",
    );
    expect(screen.getByTestId("workflow-start-intent")).not.toHaveClass("workflow-start-primary");
    expect(screen.getByTestId("workflow-start-intent")).toHaveTextContent(
      /Ouvre Brouillons & Validation/i,
    );
  });
});
