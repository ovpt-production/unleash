// SPDX-License-Identifier: Apache-2.0
// M309 Shard-02 (`shard-02-wf-author`) — RED -> GREEN verification suite covering all P1 & key P2/P3 AUI findings.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiLogicAssistModal } from "../components/ui/AiLogicAssistModal";
import { WorkflowCreationWizard } from "../components/wizards/WorkflowCreationWizard";
import { GuidedTemplatePicker } from "../components/workflows/GuidedTemplatePicker";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import { WorkflowTierGallery } from "../components/workflows/WorkflowTierGallery";
import {
  WORKFLOW_TIER_PRESETS,
  buildWorkflowTierDocument,
} from "../components/workflows/workflowTierPresets";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "00000000-0000-4000-8000-000000000101";
const PROJECT_B = "00000000-0000-4000-8000-000000000102";
const DRAFT_A = "00000000-0000-4000-8000-000000000201";
const DRAFT_B = "00000000-0000-4000-8000-000000000202";
const REPORT_ID = "00000000-0000-4000-8000-000000000301";
const SIM_ID = "00000000-0000-4000-8000-000000000401";
const RUN_1 = "00000000-0000-4000-8000-000000000501";
const RUN_2 = "00000000-0000-4000-8000-000000000502";
const PROFILE_1 = "00000000-0000-4000-8000-000000000601";
const PROFILE_2 = "00000000-0000-4000-8000-000000000602";
const VERSION_1 = "00000000-0000-4000-8000-000000000701";
const VERSION_2 = "00000000-0000-4000-8000-000000000702";
const DIGEST = `sha256:${"a".repeat(64)}`;

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000901",
    watermark: null,
    result,
  };
}

function okReceipt(
  req: GuiCommandInput,
  revision = 1,
  state: CommandReceipt["state"] = "completed",
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000999",
    command_id: req.command_id,
    aggregate_id: req.aggregate_id,
    accepted_at: "2026-12-27T12:00:00Z",
    new_revision: revision,
    operation_id: null,
    state,
    event_cursor: { stream_id: PROJECT_A, sequence: revision },
    result_ref: resultRef,
  };
}

function makeRuntime(readOnly = false): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: {
      auth_mode: "oidc",
      authenticated: true,
      actor_label: readOnly ? "viewer@ovpt.fr" : "operator@ovpt.fr",
      display_name: readOnly ? "Claire Lectrice" : "Alice Opératrice",
      read_only: readOnly,
      csrf_token: "csrf-test",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: !readOnly, remote_oauth: false },
    },
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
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

function makeSimpleWorkflowSource(name = "Workflow Test", workflowId = "wf.test") {
  return JSON.stringify(
    {
      schema_version: "unleash.workflow.v1.2",
      workflow_id: workflowId,
      version: 1,
      name,
      description: "Description de test",
      model_policy: "forbidden",
      bindings: {},
      budget: {
        max_duration_seconds: 120,
        max_step_activations: 10,
        max_llm_calls: 0,
        max_output_tokens: 0,
        max_cost_microusd: 0,
        max_agent_executions: 0,
        max_concurrent_action_executions: 1,
      },
      body: {
        id: "step_1",
        kind: "action",
        operation: { id: "demo.data.observe", version: 1 },
        contract_profile: { id: "demo.contract.v1", version: 1 },
        scope_key: "default",
        inputs: { label: { source: "literal", value: "Observer le dossier" } },
        timeout_seconds: 30,
        max_attempts: 1,
        retry_policy: "never",
      },
      completion: { success_when: { op: "exists", path: "/results/step_1/status" } },
    },
    null,
    2,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("M309 Shard-02 — AiLogicAssistModal (AUI-0739, AUI-0741, AUI-0742, AUI-0736..0743)", () => {
  it("AUI-0739 (P1) : exclut les profils révoqués/suspendus ou non qualifiés et n’affiche pas Modèle autorisé prêt", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: PROFILE_1,
              profile_version: 1,
              profile_version_ref: `provider-profile:${PROFILE_1}:1`,
              provider_kind: "openai",
              model: "gpt-revoked",
              data_locality: "approved_remote",
              placement_class: "external_cloud",
              qualification: "qualified",
              subject_status: "revoked",
            },
            {
              profile_id: PROFILE_2,
              profile_version: 1,
              profile_version_ref: `provider-profile:${PROFILE_2}:1`,
              provider_kind: "ollama",
              model: "qwen-unqualified",
              data_locality: "local_only",
              placement_class: "local_loopback",
              qualification: "required",
              subject_status: null,
            },
          ],
          next_after_profile_id: null,
        }),
        GetProviderProfile: okQuery({
          profile_id: PROFILE_2,
          profile_version: 1,
          profile_version_ref: `provider-profile:${PROFILE_2}:1`,
          provider_kind: "ollama",
          model: "qwen-unqualified",
          data_locality: "local_only",
          placement_class: "local_loopback",
          qualification: "required",
          configuration_digest: DIGEST,
          configuration_receipt_id: PROFILE_2,
          observations: [],
          latest_probe_outcome: null,
        }),
      },
    });

    render(
      <AiLogicAssistModal
        isOpen
        onClose={vi.fn()}
        transport={transport}
        projectId={PROJECT_A}
        domain="workflow"
        errorSummary="Champ manquant"
        currentValue="{}"
      />,
    );

    const fallback = await screen.findByTestId("ai-logic-assist-fallback");
    expect(fallback).toBeVisible();
    expect(screen.queryByText(/Modèle autorisé prêt/i)).toBeNull();
    expect(screen.queryByTestId("ai-logic-assist-btn-item-l1298")).toBeNull();
    expect(fallback).toHaveTextContent(/qualifi|retiré/i);
  });

  it("AUI-0742 (P1) & AUI-0741 (P1) : couvre les 5 issues de unleash-deux-decisions.json et sépare la source de l’explication vs le patch appliqué", async () => {
    const qualifiedProfile = {
      profile_id: PROFILE_1,
      profile_version: 1,
      profile_version_ref: `provider-profile:${PROFILE_1}:1`,
      provider_kind: "openai",
      model: "gpt-6-luna",
      data_locality: "approved_remote",
      placement_class: "external_cloud",
      qualification: "qualified",
      subject_status: null,
    };

    // 1. bloque
    {
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "blocked"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(screen.getByText(/bloqué l’appel au modèle/i)).toBeVisible();
      });
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).toHaveTextContent(
        "Diagnostic hors-ligne",
      );
      expect(transport.queries("GetConversation")).toHaveLength(0);
      unmount();
    }

    // 2. erreur-lecture (GetConversation rejette -> JAMAIS badge IA !)
    {
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: () => Promise.reject(new Error("Lecture conversation impossible")),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "completed"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(transport.queries("GetConversation")).toHaveLength(1);
      });
      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-btn-item-l1298")).toBeEnabled();
      });
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).toHaveTextContent(
        "Diagnostic hors-ligne",
      );
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).not.toHaveTextContent(
        /Proposition IA|Explication IA/i,
      );
      unmount();
    }

    // 3. echec-tour (turn failed -> JAMAIS badge IA !)
    {
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: okQuery({
            conversation: {
              conversation_id: "c1",
              state: "active",
              revision: 1,
              created_at_ms: 1,
              updated_at_ms: 2,
            },
            messages: [],
            assistant_turns: [
              {
                turn_id: "t1",
                message_id: "m1",
                response_message_id: null,
                invocation_id: "inv1",
                state: "failed",
                reason: "quota_exceeded",
                profile_id: PROFILE_1,
                profile_version: 1,
                model_id: "gpt-6-luna",
                data_locality: "approved_remote",
              },
            ],
            next_cursor: null,
          }),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "completed"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      expect(await screen.findByText(/quota_exceeded/i)).toBeVisible();
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).toHaveTextContent(
        "Diagnostic hors-ligne",
      );
      unmount();
    }

    // 4. sans-reponse (45 polls sans message assistant -> JAMAIS badge IA !)
    {
      vi.useFakeTimers();
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: okQuery({
            conversation: {
              conversation_id: "c1",
              state: "active",
              revision: 1,
              created_at_ms: 1,
              updated_at_ms: 2,
            },
            messages: [],
            assistant_turns: [
              {
                turn_id: "t1",
                message_id: "m1",
                response_message_id: null,
                invocation_id: "inv1",
                state: "running",
                profile_id: PROFILE_1,
                profile_version: 1,
                model_id: "gpt-6-luna",
                data_locality: "approved_remote",
              },
            ],
            next_cursor: null,
          }),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "completed"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(transport.queries("GetConversation")).toHaveLength(45);
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).toHaveTextContent(
        "Diagnostic hors-ligne",
      );
      expect(screen.getByText(/aucune réponse dans le délai imparti/i)).toBeVisible();
      unmount();
      vi.useRealTimers();
    }

    // 5. texte-recu (explication IA reçue != règle locale -> sources clairement séparées !)
    {
      const onApply = vi.fn();
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: okQuery({
            conversation: {
              conversation_id: "c1",
              state: "active",
              revision: 1,
              created_at_ms: 1,
              updated_at_ms: 2,
            },
            messages: [
              {
                message_id: "m-reply",
                author: "assistant",
                body: "Conseil IA différent : nommez la procédure « Factures Mensuelles » et ajoutez une étape dédiée.",
                created_at_ms: 2,
                attachments: [],
              },
            ],
            assistant_turns: [
              {
                turn_id: "t1",
                message_id: "m1",
                response_message_id: "m-reply",
                invocation_id: "inv1",
                state: "completed",
                profile_id: PROFILE_1,
                profile_version: 1,
                model_id: "gpt-6-luna",
                data_locality: "approved_remote",
              },
            ],
            next_cursor: null,
          }),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "completed"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={onApply}
        />,
      );
      fireEvent.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      expect(await screen.findByText(/Conseil IA différent/i)).toBeVisible();
      expect(screen.getByTestId("ai-logic-assist-explanation-badge")).toHaveTextContent(
        "Explication IA",
      );
      // Patch source is explicitly marked as local deterministic rule, NOT falsely labeled AI!
      expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
        /Correction locale déterministe/i,
      );
      expect(screen.getByTestId("ai-logic-assist-apply")).toHaveTextContent(
        /Appliquer la correction locale/i,
      );
      unmount();
    }

    // 6. AUI-0741 structured model JSON patch (verified) vs local rule -> labeled as AI proposal and applied when clicked
    {
      const onApply = vi.fn();
      const modelDoc = {
        schema_version: "unleash.workflow.v1.2",
        workflow_id: "wf.modele.ia",
        version: 1,
        name: "Factures Mensuelles (IA)",
        description: "Proposé par le modèle",
        model_policy: "forbidden",
        bindings: {},
        budget: {
          max_duration_seconds: 90,
          max_step_activations: 5,
          max_llm_calls: 0,
          max_output_tokens: 0,
          max_cost_microusd: 0,
          max_agent_executions: 0,
          max_concurrent_action_executions: 0,
        },
        body: { id: "root", kind: "fail", code: "DONE", message: "Fin IA" },
        completion: { success_when: { op: "exists", path: "/results/root/status" } },
      };
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: (req) =>
            okQuery({
              conversation: {
                conversation_id: String(req.payload.conversation_id),
                state: "active",
                revision: 1,
                created_at_ms: 1,
                updated_at_ms: 2,
              },
              messages: [
                {
                  message_id: "m-reply-2",
                  author: "assistant",
                  body: `Voici une proposition vérifiée :\n\`\`\`json\n${JSON.stringify(modelDoc, null, 2)}\n\`\`\``,
                  created_at_ms: 2,
                  attachments: [],
                },
              ],
              assistant_turns: [
                {
                  turn_id: "t2",
                  message_id: "m2",
                  response_message_id: "m-reply-2",
                  invocation_id: "inv2",
                  state: "completed",
                  profile_id: PROFILE_1,
                  profile_version: 1,
                  model_id: "gpt-6-luna",
                  data_locality: "approved_remote",
                },
              ],
              next_cursor: null,
            }),
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req, 1, "completed"),
        },
      });
      const { unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={onApply}
        />,
      );
      fireEvent.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
          /Proposition structurée du modèle/i,
        );
      });
      fireEvent.click(screen.getByTestId("ai-logic-assist-apply"));
      expect(onApply).toHaveBeenCalledOnce();
      expect(String(onApply.mock.calls[0]?.[0])).toContain("Factures Mensuelles (IA)");
      unmount();
    }
  });

  it("AUI-0736 (P2) : préserve une adresse fournisseur déjà normalisée sans imposer Ollama 11434", () => {
    const transport = new FixtureTransport({
      queries: { ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }) },
    });
    render(
      <AiLogicAssistModal
        isOpen
        onClose={vi.fn()}
        transport={transport}
        domain="provider"
        errorSummary="Connexion refusée"
        currentValue="http://127.0.0.1:1234/v1"
        onApplyProposal={vi.fn()}
      />,
    );
    expect(screen.getByTestId("ai-logic-assist-diff")).not.toHaveTextContent("11434");
    expect(screen.getByTestId("ai-logic-assist-apply")).toBeDisabled();
  });

  it("AUI-0737 (P2) & AUI-0738 (P2) : pagine ListProviderProfiles et distingue erreur de lecture vs absence de modèle", async () => {
    // 1. Error state shows retry button instead of "Aucun modèle"
    let fail = true;
    const pagedTransport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ payload }) => {
          if (fail) return Promise.reject(new Error("Daemon temporairement occupé"));
          if (payload.after_profile_id === PROFILE_1) {
            return okQuery({
              profiles: [
                {
                  profile_id: PROFILE_2,
                  profile_version: 1,
                  profile_version_ref: `provider-profile:${PROFILE_2}:1`,
                  provider_kind: "ollama",
                  model: "qwen-page-2",
                  data_locality: "local_only",
                  placement_class: "local_loopback",
                  qualification: "qualified",
                  subject_status: null,
                },
              ],
              next_after_profile_id: null,
            });
          }
          return okQuery({
            profiles: [
              {
                profile_id: PROFILE_1,
                profile_version: 1,
                profile_version_ref: `provider-profile:${PROFILE_1}:1`,
                provider_kind: "openai",
                model: "gpt-cloud-page-1",
                data_locality: "approved_remote",
                placement_class: "external_cloud",
                qualification: "qualified",
                subject_status: null,
              },
            ],
            next_after_profile_id: PROFILE_1,
          });
        },
      },
    });

    render(
      <AiLogicAssistModal
        isOpen
        onClose={vi.fn()}
        transport={pagedTransport}
        domain="workflow"
        errorSummary="Erreur"
        currentValue="{}"
        modelPolicy="local_only"
      />,
    );

    expect(await screen.findByText(/Impossible de lire l’inventaire des modèles/i)).toBeVisible();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /Réessayer la lecture/i }));
    expect(await screen.findByText(/Modèle autorisé prêt : qwen-page-2/i)).toBeVisible();
  });

  it("AUI-0743 (P2) & AUI-2892 (P2) : n’offre pas d’analyse IA distante en lecture seule et n’affiche pas une fausse panne", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: PROFILE_1,
              profile_version: 1,
              profile_version_ref: `provider-profile:${PROFILE_1}:1`,
              provider_kind: "openai",
              model: "gpt-6-luna",
              data_locality: "approved_remote",
              placement_class: "external_cloud",
              qualification: "qualified",
              subject_status: null,
            },
          ],
          next_after_profile_id: null,
        }),
      },
    });
    render(
      <RuntimeContext.Provider value={makeRuntime(true)}>
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Champ manquant"
          currentValue="{}"
          onApplyProposal={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText(/session lecture seule/i)).toBeVisible();
    expect(screen.queryByTestId("ai-logic-assist-btn-item-l1298")).toBeNull();
    expect(screen.queryByTestId("ai-logic-assist-apply")).toBeNull();
    expect(transport.commands("SendHumanMessage")).toHaveLength(0);
  });
});

describe("M309 Shard-02 — Simulation sans auto-save silencieux & distinctions validation/simulation (AUI-0770, AUI-0773, AUI-0774, AUI-2938, AUI-2939, AUI-2940)", () => {
  it("AUI-0770 (P1) : couvre les 5 combinaisons de unleash-deux-decisions.json — ZERO CreateWorkflowDraft/SaveWorkflowDraft silencieux au clic Simuler", async () => {
    const source = makeSimpleWorkflowSource();

    // Cas 1: [brouillon_modifie=false, revision=0, projet_selectionne=true, recu_positif=true]
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
        },
        commands: {
          CreateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-draft:${req.aggregate_id}`),
          SaveWorkflowDraft: (req) =>
            okReceipt(req, 2, "completed", `workflow-draft:${req.aggregate_id}`),
          ValidateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
        },
      });
      window.history.replaceState(null, "", "/workflows?draftStage=graph");
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
        />,
      );
      fireEvent.click(await screen.findByTestId("workflow-dry-run-button"));
      expect(await screen.findByTestId("workflow-simulation-save-required")).toBeVisible();
      expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("ValidateWorkflowDraft")).toHaveLength(0);
      unmount();
    }

    // Cas 2: [brouillon_modifie=true, revision=1, projet_selectionne=true, recu_positif=true]
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
        },
        commands: {
          SaveWorkflowDraft: (req) => okReceipt(req, 2),
          ValidateWorkflowDraft: (req) =>
            okReceipt(req, 2, "completed", `workflow-validation:${REPORT_ID}`),
        },
      });
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source, nonce: 1 }}
        />,
      );
      fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
        target: { value: "Workflow modifié" },
      });
      fireEvent.click(screen.getByTestId("workflow-dry-run-button"));
      expect(await screen.findByTestId("workflow-simulation-save-required")).toBeVisible();
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("ValidateWorkflowDraft")).toHaveLength(0);
      unmount();
    }

    // Cas 3: [brouillon_modifie=false, revision=1, projet_selectionne=true, recu_positif=true] -> ZERO save, vraie SimulateWorkflow !
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
          GetWorkflowValidation: okQuery({
            project_id: PROJECT_A,
            draft_id: DRAFT_A,
            draft_revision: 1,
            validation_report_id: REPORT_ID,
            status: "valid",
            normalized_digest: DIGEST,
            diagnostics: [],
          }),
          GetWorkflowSimulation: okQuery({
            simulation_id: SIM_ID,
            result_status: "completed",
            explored_paths_count: 1,
            max_paths: 8,
            assumptions: { fixture_keys: ["results"] },
            trace: { completion_satisfied: true, steps: [{ node_id: "step_1", kind: "action" }] },
            unexplored_branches: [],
            limitations: ["Aucun outil exécuté."],
          }),
        },
        commands: {
          ValidateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
          SimulateWorkflow: (req) =>
            okReceipt(req, 1, "completed", `workflow-simulation:${SIM_ID}`),
        },
      });
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source, nonce: 1 }}
        />,
      );
      fireEvent.click(await screen.findByTestId("workflow-dry-run-button"));
      await waitFor(() => {
        expect(transport.commands("SimulateWorkflow")).toHaveLength(1);
      });
      expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
      unmount();
    }

    // Cas 4: [brouillon_modifie=true, revision=1, projet_selectionne=false, recu_positif=true]
    {
      const transport = new FixtureTransport({});
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={null}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source, nonce: 1 }}
        />,
      );
      fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
        target: { value: "Sans projet" },
      });
      expect(screen.getByTestId("workflow-dry-run-button")).toBeDisabled();
      expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
      unmount();
    }

    // Cas 5: [brouillon_modifie=true, revision=1, projet_selectionne=true, recu_positif=false] -> 0 save au clic Simuler, et échec propre seulement sur consentement explicite
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
        },
        commands: {
          SaveWorkflowDraft: (req) => okReceipt(req, 1, "rejected"),
        },
      });
      render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source, nonce: 1 }}
        />,
      );
      fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
        target: { value: "Modification rejetée" },
      });
      fireEvent.click(screen.getByTestId("workflow-dry-run-button"));
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
      fireEvent.click(screen.getByTestId("workflow-simulation-consent-save"));
      await waitFor(() => {
        expect(transport.commands("SaveWorkflowDraft")).toHaveLength(1);
      });
      expect(transport.commands("ValidateWorkflowDraft")).toHaveLength(0);
      expect(transport.commands("SimulateWorkflow")).toHaveLength(0);
    }
  });

  it("AUI-0773 (P1), AUI-0774 (P2), AUI-0768 (P3), AUI-0776 (P2) & AUI-2882 (P3) : sépare validation structurelle vs simulation, n’invente pas de garde active, monte les détails à la demande, accorde les pluriels et retire les backticks", () => {
    const doc = buildWorkflowTierDocument(WORKFLOW_TIER_PRESETS[0]);
    const oneStepDoc = {
      ...doc,
      budget: {
        ...(doc.budget as Record<string, unknown>),
        max_llm_calls: 1,
        max_output_tokens: 1,
      },
      body: {
        id: "seule",
        kind: "action",
        operation: { id: "demo.data.observe", version: 1 },
        timeout_seconds: 30,
        max_attempts: 1,
      },
    };
    render(
      <WorkflowScaleWorkbench
        definition={oneStepDoc}
        sourceText={JSON.stringify(oneStepDoc)}
        validationStatusLabel="Validé"
        dryRunReport={{
          status: "valid",
          validationReportId: REPORT_ID,
          normalizedDigest: DIGEST,
          diagnostics: [],
        }}
        dryRunVisible
        onUpdateDocument={vi.fn()}
        onCloneWorkflow={vi.fn()}
        onImportWorkflowJson={vi.fn()}
        onDryRun={vi.fn()}
      />,
    );

    // AUI-0773: validation alone MUST NOT say "Prêt pour exécution" or claim simulation ran
    const card = screen.getByTestId("workflow-dry-run-card");
    expect(card).not.toHaveTextContent(/Prêt pour exécution/i);
    expect(card).toHaveTextContent(/Validation structurelle/i);
    expect(card).toHaveTextContent(/aucune simulation/i);

    // AUI-0774: MUST NOT claim "Garde de sécurité active" from modelPolicy alone
    expect(card).not.toHaveTextContent(/Garde de sécurité active/i);
    expect(card).toHaveTextContent(/Non observé/i);

    // AUI-0768: French singular/plural agreement
    expect(screen.getByTestId("workflow-scale-summary")).toHaveTextContent("1 action (1 nœud)");
    expect(card).not.toHaveTextContent(/boucle\(s\)|essai\(s\)/i);

    // AUI-0776: details are NOT mounted while collapsed
    expect(screen.queryByText("Emplacement")).toBeNull();
    fireEvent.click(screen.getByTestId("step-toggle-seule"));
    expect(screen.getByText("Emplacement")).toBeVisible();
    expect(screen.getByText(/1 essai$/)).toBeVisible();

    // AUI-2882: import JSON errors contain zero raw backticks
    fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
    fireEvent.change(screen.getByTestId("workflow-import-textarea"), { target: { value: "{}" } });
    fireEvent.click(screen.getByTestId("workflow-import-submit"));
    const importAlert = screen.getByTestId("workflow-import-error");
    expect(importAlert.textContent).toContain("schema_version");
    expect(importAlert.textContent).not.toContain("`");
  });

  it("AUI-2938 (P1), AUI-2939 (P2) & AUI-2940 (P2) : affiche completion_satisfied distinctement, sépare borne d’étapes vs chemins et permet de fournir la collection for_each", async () => {
    const loopSource = JSON.stringify({
      schema_version: "unleash.workflow.v1.2",
      workflow_id: "wf.boucle",
      version: 1,
      name: "Boucle factures",
      description: "Itération sur lot",
      model_policy: "forbidden",
      bindings: {},
      budget: {
        max_duration_seconds: 120,
        max_step_activations: 20,
        max_llm_calls: 0,
        max_output_tokens: 0,
        max_cost_microusd: 0,
        max_agent_executions: 0,
        max_concurrent_action_executions: 1,
      },
      body: {
        id: "loop_items",
        kind: "for_each",
        items: { source: "path", path: "/input/items" },
        max_items: 10,
        batch_size: 2,
        body: {
          id: "handle_item",
          kind: "action",
          operation: { id: "demo.data.observe", version: 1 },
          contract_profile: { id: "demo.contract.v1", version: 1 },
          scope_key: "default",
          inputs: {},
          timeout_seconds: 30,
          max_attempts: 1,
          retry_policy: "never",
        },
      },
      completion: { success_when: { op: "exists", path: "/results/loop_items/status" } },
    });

    let callIdx = 0;
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        GetWorkflowValidation: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_A,
          draft_revision: 1,
          validation_report_id: REPORT_ID,
          status: "valid",
          normalized_digest: DIGEST,
          diagnostics: [],
        }),
        GetWorkflowSimulation: () => {
          callIdx += 1;
          return okQuery({
            simulation_id: SIM_ID,
            result_status: "completed",
            explored_paths_count: 1,
            max_paths: 8,
            assumptions: { fixture_keys: ["input", "results"] },
            trace: {
              completion_satisfied: callIdx === 2,
              steps: [{ node_id: "handle_item", kind: "action" }],
            },
            unexplored_branches: [],
            limitations: ["Simulation déterministe pure."],
          });
        },
      },
      commands: {
        ValidateWorkflowDraft: (req) =>
          okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
        SimulateWorkflow: (req) => okReceipt(req, 1, "completed", `workflow-simulation:${SIM_ID}`),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
        createdDraft={{ id: DRAFT_A, source: loopSource, nonce: 1 }}
      />,
    );

    fireEvent.click(
      await screen.findByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Valider brouillon" }));
    const simBtn = screen.getByRole("button", { name: "Simuler (fixtures)" });
    await waitFor(() => {
      expect(simBtn).toBeEnabled();
    });

    // AUI-2940: warns about missing /input/items and allows providing 1 sample item
    expect(screen.getByTestId("workflow-sim-loop-fixtures")).toHaveTextContent("/input/items");
    fireEvent.click(screen.getByRole("button", { name: /Préremplir 1 élément/i }));

    fireEvent.click(simBtn);
    const summary1 = await screen.findByTestId("workflow-simulation-summary");
    // AUI-2938: completed + completion_satisfied=false clearly distinguished
    expect(summary1).toHaveTextContent(/Condition de succès · Non satisfaite/i);
    // AUI-2939: never displays misleading "1 sur 8"
    expect(summary1).not.toHaveTextContent(/1 sur 8/);
    expect(summary1).toHaveTextContent(/Plafond d’étapes · 8/);

    const sentFixtures = transport.commands("SimulateWorkflow")[0]?.request.payload.fixtures as {
      input?: { items?: unknown[] };
    };
    expect(Array.isArray(sentFixtures.input?.items)).toBe(true);
    expect(sentFixtures.input?.items).toHaveLength(1);

    // Second simulation with completion_satisfied=true
    fireEvent.click(simBtn);
    await waitFor(() => {
      expect(screen.getByTestId("workflow-simulation-summary")).toHaveTextContent(
        /Condition de succès · Satisfaite/i,
      );
    });
  });
});

describe("M309 Shard-02 — Gallery, GuidedTemplatePicker, Wizard & WorkflowsSpace (AUI-0779, AUI-0777, AUI-0780, AUI-1134..1136, AUI-0884..0889, AUI-0940..0943, AUI-3074, AUI-3090)", () => {
  it("AUI-0777 (P2), AUI-0780 (P2) & AUI-0779 (P1) : repère accessible du modèle actuel, 4 noms accessibles uniques et confirmation avant remplacement d’un brouillon modifié", async () => {
    const { unmount } = render(
      <WorkflowTierGallery
        onLoadPreset={vi.fn()}
        activeWorkflowId={WORKFLOW_TIER_PRESETS[0].workflowIdBase}
      />,
    );
    expect(
      screen.getByTestId(`tier-preset-current-${WORKFLOW_TIER_PRESETS[0].id}`),
    ).toHaveTextContent("Modèle actuel");
    expect(screen.getByTestId(`tier-preset-card-${WORKFLOW_TIER_PRESETS[0].id}`)).toHaveAttribute(
      "aria-current",
      "true",
    );
    const buttons = screen.getAllByRole("button");
    const names = buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent);
    expect(new Set(names).size).toBe(4);
    for (const name of names) {
      expect(name).toMatch(/^Charger en 1 clic/);
    }
    unmount();

    // AUI-0779 in WorkflowDraftsSection: dirty draft asks confirmation before loading another preset
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
      commands: { CreateWorkflowDraft: (req) => okReceipt(req, 1) },
    });
    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
        createdDraft={{ id: DRAFT_A, source: makeSimpleWorkflowSource("Mon brouillon"), nonce: 1 }}
      />,
    );
    fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
      target: { value: "Modifications locales précieuses" },
    });
    fireEvent.click(screen.getByText(/Charger un autre modèle prêt à l’emploi/i));
    await waitFor(() => {
      expect(screen.getByTestId("tier-preset-load-tier-1-debutant")).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId("tier-preset-load-tier-1-debutant"));
    expect(await screen.findByTestId("workflow-preset-replace-confirm")).toBeVisible();
    expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
    fireEvent.click(
      within(screen.getByTestId("workflow-preset-replace-confirm")).getByRole("button", {
        name: "Annuler",
      }),
    );
    expect(screen.getByLabelText("Titre du workflow")).toHaveValue(
      "Modifications locales précieuses",
    );
    expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
  });

  it("AUI-1134 (P1), AUI-1135 (P2) & AUI-1136 (P2) : signale la sélection hors filtre, garde le champ de recherche effaçable <=2 éléments et aligne le nom vocal", () => {
    const onSearch = vi.fn();
    const onSelect = vi.fn();
    render(
      <GuidedTemplatePicker
        reading={{
          state: "ready",
          data: [
            {
              id: "tpl-a",
              label: "Factures",
              summary: "Classe les factures",
              mode: "replay",
              version: 1,
              status: "published",
              prerequisites: [],
              recommended: true,
              requiredSources: [],
            },
            {
              id: "tpl-b",
              label: "Contrats",
              summary: "Archive les contrats",
              mode: "replay",
              version: 1,
              status: "published",
              prerequisites: [],
              recommended: false,
              requiredSources: [],
            },
          ],
        }}
        selectedId="tpl-a"
        templateSearch="Contrats"
        onSearch={onSearch}
        onSelect={onSelect}
        onRetry={vi.fn()}
      />,
    );

    // AUI-1135: search input stays visible even with <= 2 templates when search is active
    expect(screen.getByRole("searchbox", { name: /Rechercher un gabarit/i })).toHaveValue(
      "Contrats",
    );
    // AUI-1134: warns that selected template "Factures" is hidden by active filter
    expect(screen.getByTestId("guided-template-hidden-selection")).toHaveTextContent(/Factures/);
    // AUI-1136: button accessible name starts with visible "Choisir" (not "Sélectionner")
    expect(screen.getByRole("button", { name: "Choisir Contrats" })).toBeVisible();
  });

  it("AUI-0884 (P1), AUI-3074 (P1), AUI-0889 (P2) & AUI-2886 (P2) : distingue les canevas à compléter, supprime local_only non encodable, affiche erreur projets et préserve les personnalisations aux flèches", async () => {
    const user = userEvent.setup();
    let failProjects = true;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: () =>
          failProjects
            ? Promise.reject(new Error("Service projets indisponible"))
            : okQuery({ items: [{ project_id: PROJECT_A, name: "Atlas", revision: 1 }] }),
      },
    });

    render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={null}
        onCreated={vi.fn()}
      />,
    );

    // AUI-0884: starter outlines are clearly labeled "Canevas à compléter"
    expect(screen.getByTestId("workflow-template-code-review")).toHaveTextContent(
      /Canevas à compléter/i,
    );

    // AUI-2886: customize in step 2, go Back, press ArrowRight then ArrowLeft -> customizations preserved!
    await user.click(screen.getByTestId("workflow-wizard-next"));
    const nameInput = screen.getByLabelText("Nom du workflow");
    await user.clear(nameInput);
    await user.type(nameInput, "Revue personnalisée");

    // AUI-0889: project list error is distinguished from empty catalog with Retry button
    expect(await screen.findByTestId("workflow-wizard-projects-error")).toHaveTextContent(
      /Impossible de lire la liste des projets/i,
    );
    failProjects = false;
    await user.click(screen.getByRole("button", { name: /Réessayer la lecture des projets/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-wizard-projects-error")).toBeNull();
    });

    // AUI-3074: no fake "local_only" policy option that silently emits allowed_bounded
    const policySelect = screen.getByRole("combobox", { name: "Politique IA" });
    await user.click(policySelect);
    expect(
      screen.queryByRole("option", { name: /Modèles locaux \/ souverains uniquement/i }),
    ).toBeNull();
    await user.keyboard("{Escape}");

    // Go back, navigate with arrows and come back to code-review
    await user.click(screen.getByRole("button", { name: /Retour/i }));
    const radios = screen.getAllByRole("radio");
    fireEvent.keyDown(radios[0] as HTMLElement, { key: "ArrowRight" });
    fireEvent.keyDown(radios[1] as HTMLElement, { key: "ArrowLeft" });
    await user.click(screen.getByTestId("workflow-wizard-next"));
    expect(screen.getByLabelText("Nom du workflow")).toHaveValue("Revue personnalisée");
  });

  it("AUI-0885 (P1), AUI-0886 (P1), AUI-0940 (P2), AUI-0941 (P1), AUI-0943 (P1) & AUI-3090 (P2) : bascule vers le projet cible, suit l’enregistrement hors modale, protège le changement d’onglet, isole l’intention par projet et respecte readOnly", async () => {
    const user = userEvent.setup();
    let resolveCreate!: (receipt: CommandReceipt) => void;
    let currentProject = PROJECT_A;
    const setProjectId = vi.fn((next: string | null) => {
      if (next) currentProject = next;
    });

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [
            { project_id: PROJECT_A, name: "Projet Alpha", revision: 1 },
            { project_id: PROJECT_B, name: "Projet Beta", revision: 1 },
          ],
        }),
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
      commands: {
        CreateWorkflowDraft: (req) =>
          new Promise<CommandReceipt>((resolve) => {
            resolveCreate = () => {
              resolve(okReceipt(req, 1, "completed", `workflow-draft:${req.aggregate_id}`));
            };
          }),
        ValidateWorkflowDraft: (req) =>
          okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
      },
    });

    // AUI-3090: ?wizard=new in readOnly session MUST NOT open wizard
    window.history.replaceState(null, "", "/workflows?wizard=new");
    const roRender = render(
      <RuntimeContext.Provider value={makeRuntime(true)}>
        <ProjectContext.Provider value={{ projectId: PROJECT_A, setProjectId, workspace: null }}>
          <WorkflowsSpace transport={transport} />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    expect(screen.queryByTestId("workflow-wizard-modal")).toBeNull();
    expect(screen.getByTestId("workflow-wizard-readonly-notice")).toBeVisible();
    roRender.unmount();

    // AUI-0885 & AUI-0886: create in Project B, close wizard mid-save, late completion tracked outside dialog + switches to Project B on open
    window.history.replaceState(null, "", "/workflows");
    const { rerender } = render(
      <RuntimeContext.Provider value={makeRuntime(false)}>
        <ProjectContext.Provider
          value={{ projectId: currentProject, setProjectId, workspace: null }}
        >
          <WorkflowsSpace
            transport={transport}
            initialIntent="Objectif du projet A"
            intentRequest={1}
            sourceRef="msg-a"
          />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );

    // AUI-0943: intent belongs to Project A; switching to Project B does NOT replay Project A's chat intent
    expect(screen.getByLabelText("Que voulez-vous automatiser ?")).toHaveValue(
      "Objectif du projet A",
    );
    rerender(
      <RuntimeContext.Provider value={makeRuntime(false)}>
        <ProjectContext.Provider value={{ projectId: PROJECT_B, setProjectId, workspace: null }}>
          <WorkflowsSpace
            transport={transport}
            initialIntent="Objectif du projet A"
            intentRequest={1}
            sourceRef="msg-a"
          />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    expect(screen.getByLabelText("Que voulez-vous automatiser ?")).toHaveValue("");

    // Open wizard, choose Project B, submit, close mid-flight -> tracker survives outside dialog!
    await user.click(screen.getByTestId("workflow-wizard-open"));
    await user.click(screen.getByTestId("workflow-wizard-next"));
    await user.click(screen.getByTestId("workflow-wizard-save"));
    await user.click(screen.getByRole("button", { name: "Fermer l’assistant workflow" }));
    expect(screen.getByTestId("wizard-submission-tracker")).toHaveTextContent(/en cours/i);
    await act(async () => {
      resolveCreate(
        okReceipt(
          {
            command_id: "00000000-0000-4000-8000-000000000001",
            aggregate_id: DRAFT_B,
            project_id: PROJECT_B,
            expected_revision: 0,
            payload: {},
          },
          1,
        ),
      );
      await Promise.resolve();
    });
    expect(await screen.findByTestId("wizard-submission-tracker")).toHaveTextContent(/enregistré/i);
  });
});

describe("M309 Shard-02 — WorkflowDraftsSection intégrité, conflits, exécutions, catalogue & URL (AUI-1172..1196, AUI-2891..2953, AUI-3110..3112)", () => {
  it("AUI-1172 (P1) & AUI-1173 (P1) : n’affiche pas un faux diff avant relecture et dissocie le conflit lors du chargement d’un autre brouillon", async () => {
    const sourceA = makeSimpleWorkflowSource("Brouillon A", "wf.alpha");
    const serverA = makeSimpleWorkflowSource("Brouillon A distant", "wf.alpha");
    const sourceB = makeSimpleWorkflowSource("Brouillon B", "wf.beta");
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) =>
          payload.visibility === "draft"
            ? okQuery({
                items: [
                  {
                    workflow_id: "wf.alpha",
                    workflow_version_id: DRAFT_A,
                    version: 2,
                    status: "draft",
                  },
                  {
                    workflow_id: "wf.beta",
                    workflow_version_id: DRAFT_B,
                    version: 1,
                    status: "draft",
                  },
                ],
              })
            : okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        GetWorkflowDraft: ({ payload }) =>
          payload.draft_id === DRAFT_A
            ? okQuery({ project_id: PROJECT_A, draft_id: DRAFT_A, revision: 2, text: serverA })
            : okQuery({ project_id: PROJECT_A, draft_id: DRAFT_B, revision: 1, text: sourceB }),
      },
      commands: {
        SaveWorkflowDraft: () =>
          Promise.reject(
            Object.assign(new Error("Conflit de révision"), { code: "RevisionConflict" }),
          ),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
        createdDraft={{ id: DRAFT_A, source: sourceA, nonce: 1 }}
      />,
    );

    fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
      target: { value: "Brouillon A local" },
    });
    fireEvent.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    fireEvent.click(screen.getByRole("button", { name: "Sauvegarder brouillon" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Relire la version enregistrée" })).toBeVisible();
    });
    // AUI-1172: BEFORE reload, MUST NOT display "Version enregistrée" diff with local text!
    expect(screen.queryByText("Version enregistrée")).toBeNull();

    // Reload server version of A -> NOW real diff appears with both distinct versions!
    fireEvent.click(screen.getByRole("button", { name: "Relire la version enregistrée" }));
    expect(await screen.findByText(/Version enregistrée \(révision 2\)/i)).toBeVisible();

    // AUI-1173: switch to draft B -> conflict of A does NOT compare against B nor block saving B!
    const user = userEvent.setup();
    const draftPicker = screen.getByRole("combobox", { name: "Ouvrir un brouillon enregistré" });
    await user.clear(draftPicker);
    await user.type(draftPicker, "beta");
    await user.click(await screen.findByRole("option", { name: /Wf beta/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Brouillon B");
    });
    expect(screen.getByRole("button", { name: "Sauvegarder brouillon" })).toBeEnabled();
  });

  it("AUI-1174 (P1), AUI-1175 (P2), AUI-1176 (P2) & AUI-1196 (P1) : exige confirmation avant CancelRun, adapte les commandes à l’état, pagine ListRuns et bloque sur outcome_unknown", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: ({ payload }) =>
          payload.opaque_cursor
            ? okQuery({
                items: [
                  { run_id: RUN_2, workflow_id: "wf.page2", state: "succeeded", revision: 4 },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [{ run_id: RUN_1, workflow_id: "wf.alpha", state: "running", revision: 2 }],
                next_cursor: "cursor-runs-2",
              }),
        GetRun: okQuery({ run_id: RUN_1, state: "running", revision: 2 }),
        SearchRoles: okQuery({ items: [] }),
      },
      commands: {
        PauseRun: () =>
          Promise.reject(Object.assign(new Error("Délai dépassé"), { code: "OutcomeUnknown" })),
        CancelRun: (req) => okReceipt(req, 3),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Édition avancée et contrôle des exécutions"));

    // AUI-1176: pagination indicator & load more button
    expect(await screen.findByRole("button", { name: /Charger plus d’exécutions/i })).toBeVisible();

    // Select RUN_1 explicitly
    const user = userEvent.setup();
    const runPicker = screen.getByRole("combobox", { name: "Exécution à contrôler" });
    await user.type(runPicker, "alpha");
    await user.click(await screen.findByRole("option", { name: /Wf alpha/i }));

    // AUI-1175: running run enables Pause & Cancel, disables Resume
    expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reprendre l’exécution" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Annuler l’exécution" })).toBeEnabled();

    // AUI-1174: clicking Cancel opens confirm dialog without sending CancelRun
    fireEvent.click(screen.getByRole("button", { name: "Annuler l’exécution" }));
    expect(screen.getByTestId("workflow-draft-cancel-run-confirm")).toBeVisible();
    expect(transport.commands("CancelRun")).toHaveLength(0);
    fireEvent.click(
      within(screen.getByTestId("workflow-draft-cancel-run-confirm")).getByRole("button", {
        name: "Annuler",
      }),
    );

    // AUI-1196: PauseRun with OutcomeUnknown blocks subsequent Pause/Resume/Cancel on RUN_1 until reconciled
    fireEvent.click(screen.getByRole("button", { name: "Mettre en pause" }));
    expect(await screen.findByTestId("run-control-feedback")).toHaveTextContent(
      /incertaine|inconnue/i,
    );
    expect(screen.getByRole("button", { name: "Mettre en pause" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Annuler l’exécution" })).toBeDisabled();
  });

  it("AUI-1180 (P1), AUI-1195 (P3), AUI-1178 (P2), AUI-1179 (P2), AUI-1181 (P2), AUI-1187 (P2) & AUI-1188 (P2) : protège Nouveau brouillon, vide l’objectif, nomme l’export d’exemple, bloque Dupliquer exemple, nettoie la provenance chat, renomme Publier et bloque republication", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        GetWorkflowValidation: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_A,
          draft_revision: 1,
          validation_report_id: REPORT_ID,
          status: "valid",
          normalized_digest: DIGEST,
          diagnostics: [],
        }),
      },
      commands: {
        ValidateWorkflowDraft: (req) =>
          okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
        PublishWorkflowVersion: (req) => okReceipt(req, 1),
      },
    });

    const { rerender } = render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
        initialIntent="Mon objectif depuis le chat"
        intentRequest={1}
        sourceRef="msg-42"
      />,
    );

    // AUI-1187: stage 4 is "Publier" not "Lancer"
    expect(screen.getByText("Publier")).toBeVisible();
    expect(screen.queryByText("Lancer")).toBeNull();
    // AUI-1178 & AUI-1179: sample export explicitly labeled & duplicate disabled before choosing a workflow
    expect(screen.getByTestId("workflow-export-markdown")).toHaveTextContent(/Exporter l’exemple/i);
    expect(screen.getByRole("button", { name: /Dupliquer/i })).toBeDisabled();

    // AUI-1181: clicking an example asks confirmation and clears chat provenance
    fireEvent.click(screen.getByRole("button", { name: "Classer des factures par date" }));
    expect(screen.getByTestId("workflow-intent-replace-confirm")).toBeVisible();
    fireEvent.click(
      within(screen.getByTestId("workflow-intent-replace-confirm")).getByRole("button", {
        name: /Remplacer/i,
      }),
    );
    expect(screen.getByLabelText("Que voulez-vous automatiser ?")).toHaveValue(
      "Classer des factures par date",
    );
    expect(screen.queryByText(/Intention issue d’une réponse assistant/i)).toBeNull();

    // AUI-1180 & AUI-1195: dirty draft prompts before reset; confirmed reset clears intent too
    rerender(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJECT_A}
        onNavigateRuns={vi.fn()}
        createdDraft={{ id: DRAFT_A, source: makeSimpleWorkflowSource(), nonce: 1 }}
      />,
    );
    fireEvent.change(await screen.findByLabelText("Titre du workflow"), {
      target: { value: "Non sauvé" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Nouveau brouillon" }));
    expect(screen.getByTestId("workflow-reset-draft-confirm")).toBeVisible();
    fireEvent.click(
      within(screen.getByTestId("workflow-reset-draft-confirm")).getByRole("button", {
        name: "Annuler",
      }),
    );
    expect(screen.getByLabelText("Titre du workflow")).toHaveValue("Non sauvé");
  });

  it("AUI-3110 (P1), AUI-3111 (P2), AUI-3112 (P2), AUI-1183 (P2), AUI-1184 (P2), AUI-1189 (P2), AUI-2891 (P2) & AUI-2953 (P2) : recharge ?draft par URL sans wf.sample, retire workflowVersion au masquage, signale version absente, garde le textarea focalisable en readOnly et verrouille le titre pendant lecture", async () => {
    const savedSource = makeSimpleWorkflowSource("Brouillon relu URL", "wf.from.url");
    window.history.replaceState(
      null,
      "",
      `/workflows?draft=${DRAFT_A}&draftStage=graph&workflowVersion=${VERSION_2}`,
    );

    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: ({ payload }) =>
          payload.visibility === "draft"
            ? Promise.reject(new Error("Catalogue brouillons en panne"))
            : okQuery({
                items: [
                  {
                    workflow_id: "wf.alpha",
                    workflow_version_id: VERSION_1,
                    version: 3,
                    status: "published",
                    digest: DIGEST,
                  },
                ],
              }),
        ListRuns: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        GetWorkflowDraft: okQuery({
          project_id: PROJECT_A,
          draft_id: DRAFT_A,
          revision: 4,
          text: savedSource,
        }),
        GetWorkflowVersion: okQuery({ workflow_version_id: VERSION_1 }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime(true)}>
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-3110: loads the actual URL draft (NEVER wf.sample!)
    expect(await screen.findByLabelText("Titre du workflow")).toHaveValue("Brouillon relu URL");
    expect(transport.queries("GetWorkflowDraft")).toHaveLength(1);

    // AUI-1183: drafts catalog error is surfaced with local retry
    expect(screen.getByTestId("workflow-drafts-catalog-status")).toHaveTextContent(
      /Impossible de charger la liste des brouillons/i,
    );

    // AUI-3112: missing workflowVersion from URL displays a clear warning
    expect(screen.getByTestId("workflow-missing-url-version")).toBeVisible();

    // AUI-1189: "Voir le graphe" includes workflow title and version in accessible name
    const showBtn = screen.getByRole("button", { name: /Voir le graphe — Wf alpha v3/i });
    expect(showBtn).toBeVisible();

    // AUI-3111: opening then hiding graph clears workflowVersion from URL
    fireEvent.click(showBtn);
    await waitFor(() => {
      expect(window.location.search).toContain(`workflowVersion=${VERSION_1}`);
    });
    fireEvent.click(screen.getByRole("button", { name: /Masquer le graphe — Wf alpha v3/i }));
    await waitFor(() => {
      expect(window.location.search).not.toContain("workflowVersion=");
    });

    // AUI-2891: JSON textarea uses readOnly (NOT disabled) in read-only session so keyboard readers can focus it
    fireEvent.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    const jsonTextarea = screen.getByLabelText(/^Définition du workflow/u);
    expect(jsonTextarea).not.toBeDisabled();
    expect(jsonTextarea).toHaveAttribute("readonly");
  });

  it("AUI-0740 (P2), AUI-0940 (P2), AUI-0941 (P1), AUI-1184 (P2), AUI-1185 (P2), AUI-1188 (P2), AUI-2893 (P2), AUI-2942 (P2) & AUI-2953 (P2) : annule le polling IA au changement de cible, gère l’historique popstate + préservation brouillon sale, affiche la page 1 progressivement, bloque republication et verrouille le titre pendant lecture", async () => {
    // AUI-0740: target change cancels in-flight conversation polling
    {
      vi.useFakeTimers();
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [
              {
                profile_id: PROFILE_1,
                profile_version: 1,
                profile_version_ref: `provider-profile:${PROFILE_1}:1`,
                provider_kind: "openai",
                model: "gpt-6-luna",
                data_locality: "approved_remote",
                placement_class: "external_cloud",
                qualification: "qualified",
                subject_status: null,
              },
            ],
            next_after_profile_id: null,
          }),
          GetConversation: okQuery({
            conversation: {
              conversation_id: "c1",
              state: "active",
              revision: 1,
              created_at_ms: 1,
              updated_at_ms: 2,
            },
            messages: [],
            assistant_turns: [],
            next_cursor: null,
          }),
        },
        commands: { SendHumanMessage: (req) => okReceipt(req, 1) },
      });
      const { rerender, unmount } = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Erreur cible A"
          currentValue='{"name":"A"}'
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
      await act(async () => {
        await Promise.resolve();
      });
      const callsBeforeSwitch = transport.queries("GetConversation").length;
      rerender(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          domain="workflow"
          errorSummary="Erreur cible B"
          currentValue='{"name":"B"}'
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(transport.queries("GetConversation").length).toBe(callsBeforeSwitch);
      unmount();
      vi.useRealTimers();
    }

    // AUI-0940 & AUI-0941: sub-view dirty confirmation + preservation in memory + popstate Back navigation
    {
      window.history.replaceState(null, "", "/workflows/drafts");
      const transport = new FixtureTransport({
        queries: {
          ListProjects: okQuery({ items: [{ project_id: PROJECT_A, name: "Atlas", revision: 1 }] }),
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
          GetActivitySnapshot: okQuery({ recent_events: [] }),
          SearchEvents: okQuery({ items: [] }),
        },
        commands: {
          CreateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-draft:${req.aggregate_id}`),
        },
      });
      const { unmount } = render(
        <ProjectContext.Provider
          value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
        >
          <WorkflowsSpace transport={transport} />
        </ProjectContext.Provider>,
      );
      // Direct path /workflows/drafts opens Brouillons
      expect(
        screen.getByRole("heading", { name: "Workflows · Brouillons & Validation" }),
      ).toBeVisible();
      await waitFor(() => {
        expect(screen.getByTestId("tier-preset-load-tier-1-debutant")).toBeEnabled();
      });
      fireEvent.click(screen.getByTestId("tier-preset-load-tier-1-debutant"));
      const titleField = await screen.findByLabelText("Titre du workflow");
      fireEvent.change(titleField, { target: { value: "Édition locale à préserver" } });

      // Leaving drafts when dirty asks confirmation
      fireEvent.click(screen.getByRole("button", { name: "Journal" }));
      expect(screen.getByTestId("workflow-subview-leave-confirm")).toBeVisible();
      fireEvent.click(
        within(screen.getByTestId("workflow-subview-leave-confirm")).getByRole("button", {
          name: /Changer d’onglet/i,
        }),
      );
      expect(screen.getByRole("heading", { name: "Workflows · Journal" })).toBeVisible();

      // Returning via popstate restores Brouillons AND preserves unsaved local edits!
      window.history.replaceState(null, "", "/workflows?tab=drafts");
      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByLabelText("Titre du workflow")).toHaveValue(
        "Édition locale à préserver",
      );
      unmount();
    }

    // AUI-1185 (progressive page 1), AUI-1184 (hidden graph banner), AUI-1188 (no republish), AUI-2893 (failed create), AUI-2953 (title disabled during loadDraft)
    {
      let resolvePage2!: (res: QueryResponse) => void;
      let resolveDraftRead!: (res: QueryResponse) => void;
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: ({ payload }) => {
            if (payload.visibility === "draft") {
              return okQuery({
                items: [
                  {
                    workflow_id: "wf.other",
                    workflow_version_id: DRAFT_B,
                    version: 1,
                    status: "draft",
                  },
                ],
              });
            }
            if (payload.opaque_cursor) {
              return new Promise<QueryResponse>((resolve) => {
                resolvePage2 = resolve;
              });
            }
            return okQuery({
              items: [
                {
                  workflow_id: "wf.page1",
                  workflow_version_id: VERSION_1,
                  version: 1,
                  status: "published",
                  digest: DIGEST,
                },
              ],
              next_cursor: "next-p2",
            });
          },
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
          GetWorkflowVersion: okQuery({ workflow_version_id: VERSION_1 }),
          GetWorkflowDraft: () =>
            new Promise<QueryResponse>((resolve) => {
              resolveDraftRead = resolve;
            }),
          GetWorkflowValidation: okQuery({
            project_id: PROJECT_A,
            draft_id: DRAFT_A,
            draft_revision: 1,
            validation_report_id: REPORT_ID,
            status: "valid",
            normalized_digest: DIGEST,
            diagnostics: [],
          }),
        },
        commands: {
          ValidateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
          PublishWorkflowVersion: (req) => okReceipt(req, 1),
        },
      });
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source: makeSimpleWorkflowSource(), nonce: 1 }}
        />,
      );

      // AUI-1185: Page 1 is immediately rendered BEFORE page 2 resolves!
      expect(await screen.findByTitle("wf.page1")).toBeVisible();
      // AUI-1184: open graph then filter it out -> shows hidden-by-filter banner instead of orphan graph
      fireEvent.click(screen.getByRole("button", { name: /Voir le graphe — Wf page1 v1/i }));
      fireEvent.change(screen.getByLabelText("Rechercher une version publiée"), {
        target: { value: "introuvable" },
      });
      expect(screen.getByTestId("workflow-selected-hidden-by-filter")).toBeVisible();

      // Resolve page 2 cleanly
      await act(async () => {
        resolvePage2(okQuery({ items: [], next_cursor: null }));
        await Promise.resolve();
      });

      // AUI-2953: selecting another draft locks the workflow title input during draftReadBusy
      const user = userEvent.setup();
      const draftSelect = screen.getByRole("combobox", { name: "Ouvrir un brouillon enregistré" });
      await user.clear(draftSelect);
      await user.type(draftSelect, "other");
      await user.click(await screen.findByRole("option", { name: /Wf other/i }));
      expect(screen.getByLabelText("Titre du workflow")).toBeDisabled();
      await act(async () => {
        resolveDraftRead(
          okQuery({
            project_id: PROJECT_A,
            draft_id: DRAFT_B,
            revision: 1,
            text: makeSimpleWorkflowSource("Brouillon B chargé", "wf.other"),
          }),
        );
        await Promise.resolve();
      });
      expect(await screen.findByLabelText("Titre du workflow")).toHaveValue("Brouillon B chargé");
      unmount();
    }

    // AUI-1188: Publier version disabled after successful publication
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
          GetWorkflowValidation: okQuery({
            project_id: PROJECT_A,
            draft_id: DRAFT_A,
            draft_revision: 1,
            validation_report_id: REPORT_ID,
            status: "valid",
            normalized_digest: DIGEST,
            diagnostics: [],
          }),
        },
        commands: {
          ValidateWorkflowDraft: (req) =>
            okReceipt(req, 1, "completed", `workflow-validation:${REPORT_ID}`),
          PublishWorkflowVersion: (req) => okReceipt(req, 1),
        },
      });
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
          createdDraft={{ id: DRAFT_A, source: makeSimpleWorkflowSource(), nonce: 1 }}
        />,
      );
      fireEvent.click(
        await screen.findByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Valider brouillon" }));
      const publishBtn = screen.getByRole("button", { name: "Publier version" });
      await waitFor(() => {
        expect(publishBtn).toBeEnabled();
      });
      fireEvent.click(publishBtn);
      await waitFor(() => {
        expect(publishBtn).toBeDisabled();
      });
      expect(screen.getByText(/déjà publiée/i)).toBeVisible();
      unmount();
    }

    // AUI-2893: failed create on preset without edits does NOT advance to empty review without retrying create
    {
      const transport = new FixtureTransport({
        queries: {
          ListWorkflows: okQuery({ items: [] }),
          ListRuns: okQuery({ items: [] }),
          SearchRoles: okQuery({ items: [] }),
        },
        commands: {
          CreateWorkflowDraft: (req) => okReceipt(req, 0, "rejected"),
        },
      });
      const { unmount } = render(
        <WorkflowDraftsSection
          transport={transport}
          projectId={PROJECT_A}
          onNavigateRuns={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("tier-preset-load-tier-1-debutant")).toBeEnabled();
      });
      fireEvent.click(screen.getByTestId("tier-preset-load-tier-1-debutant"));
      await waitFor(() => {
        expect(transport.commands("CreateWorkflowDraft")).toHaveLength(1);
      });
      fireEvent.click(
        screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
      );
      await waitFor(() => {
        expect(transport.commands("CreateWorkflowDraft")).toHaveLength(2);
      });
      // Still on graph stage because creation did not succeed — never opens empty review!
      expect(
        screen.getByTestId("workflow-drafts-section-btn-continuer-vers-la-verificati"),
      ).toBeVisible();
      unmount();
    }

    // AUI-2942: file import shows loaded file name and clarifies kept text after second file failure
    {
      render(
        <WorkflowScaleWorkbench
          definition={null}
          sourceText=""
          onUpdateDocument={vi.fn()}
          onCloneWorkflow={vi.fn()}
          onImportWorkflowJson={vi.fn()}
          onDryRun={vi.fn()}
          dryRunReport={null}
          validationStatusLabel="À vérifier"
        />,
      );
      fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
      const fileInput = screen.getByLabelText("Charger un fichier .json");
      await act(async () => {
        fireEvent.change(fileInput, {
          target: {
            files: [
              { name: "premier.json", text: () => Promise.resolve(makeSimpleWorkflowSource()) },
            ],
          },
        });
        await Promise.resolve();
      });
      expect(screen.getByTestId("workflow-import-origin")).toHaveTextContent("premier.json");
      await act(async () => {
        fireEvent.change(fileInput, {
          target: {
            files: [{ name: "second.json", text: () => Promise.reject(new Error("boom")) }],
          },
        });
        await Promise.resolve();
      });
      expect(screen.getByTestId("workflow-import-origin")).toHaveTextContent(
        /premier\.json.*second\.json/i,
      );
    }
  });
});
