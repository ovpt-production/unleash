// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ITerminalInitOnlyOptions, ITerminalOptions } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalPanel } from "../components/TerminalPanel";
import { AiLogicAssistModal } from "../components/ui/AiLogicAssistModal";
import { ProjectContext } from "../ipc/projectContext";
import type {
  CommandReceipt,
  GuiCommandInput,
  GuiQueryInput,
  QueryResponse,
  TerminalProjection,
} from "../ipc/types";
import { AgentDelegationForm } from "../spaces/AgentDelegationForm";
import { AgentsSpace } from "../spaces/AgentsSpace";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import type { useSpaceCommand } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

type MockActiveBuffer = {
  viewportY: number;
  baseY: number;
  length?: number;
  getLine?: (index: number) => { isWrapped: boolean } | undefined;
};

const xtermMock = vi.hoisted(() => ({
  instances: [] as {
    textarea: HTMLTextAreaElement;
    element: HTMLElement | undefined;
    write: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    options: ITerminalOptions;
    cols: number;
    rows: number;
    dispose: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    buffer: { active: MockActiveBuffer };
    scrollToLine: ReturnType<typeof vi.fn>;
    scrollPages: ReturnType<typeof vi.fn>;
    scrollLines: ReturnType<typeof vi.fn>;
    scrollToTop: ReturnType<typeof vi.fn>;
    scrollToBottom: ReturnType<typeof vi.fn>;
  }[],
  pendingWrites: [] as (() => void)[],
  deferWrites: false,
  viewportHeight: 230,
  fontSize: "15px",
  width: 252,
  resize: () => {},
  scroll: () => {},
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: ITerminalOptions;
    cols: number;
    rows: number;
    element: HTMLElement | undefined;
    textarea = document.createElement("textarea");
    dispose = vi.fn();
    buffer: { active: MockActiveBuffer } = {
      active: { viewportY: 0, baseY: 0, getLine: () => undefined },
    };
    scrollToLine = vi.fn((line: number) => {
      this.buffer.active.viewportY = line;
    });
    scrollToBottom = vi.fn(() => {
      this.buffer.active.viewportY = this.buffer.active.baseY;
    });
    scrollPages = vi.fn();
    scrollLines = vi.fn();
    scrollToTop = vi.fn();
    attachCustomWheelEventHandler() {}
    reset = vi.fn();
    onRender = vi.fn((callback: () => void) => {
      callback();
      return { dispose: vi.fn() };
    });
    onScroll = vi.fn((callback: () => void) => {
      xtermMock.scroll = callback;
      return { dispose: vi.fn() };
    });
    write = vi.fn((_text: string, callback?: () => void) => {
      if (xtermMock.deferWrites && callback) xtermMock.pendingWrites.push(callback);
      else callback?.();
    });
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    constructor(options: ITerminalOptions & ITerminalInitOnlyOptions) {
      this.options = options;
      this.cols = options.cols ?? 80;
      this.rows = options.rows ?? 24;
      xtermMock.instances.push(this);
    }
    open(host: HTMLElement) {
      this.element = document.createElement("div");
      const viewport = document.createElement("div");
      viewport.className = "xterm-viewport";
      Object.defineProperty(viewport, "clientHeight", { get: () => xtermMock.viewportHeight });
      this.element.append(this.textarea, viewport);
      host.append(this.element);
    }
  },
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJ_A = uuid(101);
const PROFILE_1 = uuid(151);
const MISSION_A = uuid(201);
const MISSION_B = uuid(202);
const REPORT_1 = uuid(301);
const ACTION_A = uuid(401);
const ACTION_B = uuid(402);
const OBS_A1 = uuid(501);
const OBS_A2 = uuid(502);
const OBS_OTHER = uuid(509);
const TERM_A = uuid(601);
const PROC_A = uuid(602);
const STREAM_ID = uuid(900);
const DATE = "2026-12-28T00:00:00Z";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: uuid(999),
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(req: GuiCommandInput, overrides: Partial<CommandReceipt> = {}): CommandReceipt {
  return {
    receipt_id: uuid(998),
    command_id: req.command_id,
    aggregate_id: req.aggregate_id,
    state: "completed",
    new_revision: req.expected_revision + 1,
    accepted_at: DATE,
    operation_id: null,
    event_cursor: { stream_id: STREAM_ID, sequence: 11 },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWorkflowDoc(name: string, workflowId: string) {
  return {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: workflowId,
    version: 1,
    name,
    description: `Description pour ${name}`,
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
    body: { id: "root", kind: "fail", code: "DONE", message: "Fin" },
    completion: { success_when: { op: "exists", path: "/results/root/status" } },
  };
}

function makeConversationReply(messageId: string, body: string, conversationId = "conv-1") {
  return okQuery({
    conversation: {
      conversation_id: conversationId,
      state: "active",
      revision: 1,
      created_at_ms: 1,
      updated_at_ms: 2,
    },
    messages: [
      {
        message_id: messageId,
        author: "assistant",
        body,
        created_at_ms: 2,
        attachments: [],
      },
    ],
    assistant_turns: [
      {
        turn_id: `turn-${messageId}`,
        message_id: `human-${messageId}`,
        response_message_id: messageId,
        invocation_id: `inv-${messageId}`,
        state: "completed",
        profile_id: PROFILE_1,
        profile_version: 1,
        model_id: "gpt-6-luna",
        data_locality: "approved_remote",
      },
    ],
    next_cursor: null,
  });
}

function makeMockCommand(): ReturnType<typeof useSpaceCommand> {
  return {
    state: { kind: "idle" },
    submit: vi.fn().mockResolvedValue(true),
    submitReceipt: vi.fn().mockResolvedValue(null),
    retryPreserved: vi.fn().mockResolvedValue(undefined),
    inspectReceipt: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  xtermMock.instances.length = 0;
  xtermMock.pendingWrites.length = 0;
  xtermMock.deferWrites = false;
  xtermMock.viewportHeight = 230;
  xtermMock.fontSize = "15px";
  xtermMock.width = 252;
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("M309 Post-V2 Flows A (AUI-5207, AUI-5209, AUI-5208, AUI-5211, AUI-5210, AUI-5213, AUI-4743)", () => {
  it("AUI-5207 (P2) : désactive l’application pendant le recalcul IA, applique la 2e réponse et gère échec et annulation", async () => {
    const user = userEvent.setup();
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

    const doc1 = makeWorkflowDoc("Proposition IA #1", "wf.ia.v1");
    const doc2 = makeWorkflowDoc("Proposition IA #2", "wf.ia.v2");

    // 1. 1re proposition -> relance en attente (bouton désactivé) -> 2e réponse appliquée
    {
      let convCall = 0;
      let secondConvId = "conv-1";
      const secondRunDeferred = deferred<QueryResponse>();
      const onApply = vi.fn();
      const onClose = vi.fn();

      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: (req) => {
            const convId = String(req.payload.conversation_id);
            convCall += 1;
            if (convCall === 1) {
              return makeConversationReply(
                "m-1",
                `Première proposition :\n\`\`\`json\n${JSON.stringify(doc1, null, 2)}\n\`\`\``,
                convId,
              );
            }
            secondConvId = convId;
            return secondRunDeferred.promise;
          },
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req),
        },
      });

      const view = render(
        <AiLogicAssistModal
          isOpen
          onClose={onClose}
          transport={transport}
          projectId={PROJ_A}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={onApply}
        />,
      );

      // 1re analyse
      await user.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
          /Proposition structurée du modèle/i,
        );
      });
      expect(screen.getByTestId("ai-logic-assist-apply")).toBeEnabled();

      // Relance maintenue en attente : bouton Appliquer désactivé, clic ignoré
      await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
      const recalculatingNotice = await screen.findByTestId("ai-logic-assist-recalculating");
      expect(recalculatingNotice).toHaveAttribute("aria-live", "polite");
      const applyBtn = screen.getByTestId("ai-logic-assist-apply");
      expect(applyBtn).toBeDisabled();
      expect(applyBtn).toHaveTextContent(/Recalcul en cours…/i);
      fireEvent.click(applyBtn);
      expect(onApply).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // 2e réponse reçue : la 2e valeur est appliquée (jamais la 1re)
      await act(async () => {
        secondRunDeferred.resolve(
          makeConversationReply(
            "m-2",
            `Deuxième proposition :\n\`\`\`json\n${JSON.stringify(doc2, null, 2)}\n\`\`\``,
            secondConvId,
          ),
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-apply")).toBeEnabled();
      });
      await user.click(screen.getByTestId("ai-logic-assist-apply"));
      expect(onApply).toHaveBeenCalledOnce();
      expect(String(onApply.mock.calls[0]?.[0])).toContain("Proposition IA #2");
      expect(String(onApply.mock.calls[0]?.[0])).not.toContain("Proposition IA #1");
      expect(onClose).toHaveBeenCalledOnce();
      view.unmount();
    }

    // 2. Cas échec lors de la relance -> repli local propre sans appliquer la proposition périmée
    {
      let convCall = 0;
      const failingRun = deferred<QueryResponse>();
      const onApply = vi.fn();
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: (req) => {
            const convId = String(req.payload.conversation_id);
            convCall += 1;
            if (convCall === 1) {
              return makeConversationReply(
                "m-ok",
                `Première proposition :\n\`\`\`json\n${JSON.stringify(doc1, null, 2)}\n\`\`\``,
                convId,
              );
            }
            return failingRun.promise;
          },
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req),
        },
      });

      const view = render(
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          projectId={PROJ_A}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={onApply}
        />,
      );

      await user.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
          /Proposition structurée du modèle/i,
        );
      });

      await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
      expect(await screen.findByTestId("ai-logic-assist-apply")).toBeDisabled();

      await act(async () => {
        failingRun.reject(new Error("Service modèle indisponible"));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
          /Correction locale déterministe/i,
        );
      });
      expect(screen.getByTestId("ai-logic-assist-apply")).toBeEnabled();
      expect(screen.getByTestId("ai-logic-assist-apply")).toHaveTextContent(
        /Appliquer la correction locale/i,
      );
      view.unmount();
    }

    // 3. Cas annulation pendant la relance : la réponse tardive est ignorée par séquence
    {
      let convCall = 0;
      const cancelledRun = deferred<QueryResponse>();
      const onApply = vi.fn();
      const onClose = vi.fn();
      const transport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({
            profiles: [qualifiedProfile],
            next_after_profile_id: null,
          }),
          GetConversation: (req) => {
            const convId = String(req.payload.conversation_id);
            convCall += 1;
            if (convCall === 1) {
              return makeConversationReply(
                "m-first",
                `Première proposition :\n\`\`\`json\n${JSON.stringify(doc1, null, 2)}\n\`\`\``,
                convId,
              );
            }
            return cancelledRun.promise;
          },
        },
        commands: {
          SendHumanMessage: (req) => okReceipt(req),
        },
      });

      const view = render(
        <AiLogicAssistModal
          isOpen
          onClose={onClose}
          transport={transport}
          projectId={PROJ_A}
          domain="workflow"
          errorSummary="Champ name manquant"
          currentValue="{}"
          onApplyProposal={onApply}
        />,
      );

      await user.click(await screen.findByTestId("ai-logic-assist-btn-item-l1298"));
      await waitFor(() => {
        expect(screen.getByTestId("ai-logic-assist-patch-source")).toHaveTextContent(
          /Proposition structurée du modèle/i,
        );
      });

      await user.click(screen.getByTestId("ai-logic-assist-btn-item-l1298"));
      expect(await screen.findByTestId("ai-logic-assist-apply")).toBeDisabled();

      await user.click(screen.getByTestId("ai-logic-assist-cancel"));
      expect(onClose).toHaveBeenCalledOnce();

      // Résoudre tardivement la relance annulée : aucune application ni mise à jour avec doc2
      await act(async () => {
        cancelledRun.resolve(
          makeConversationReply(
            "m-late",
            `Tardive :\n\`\`\`json\n${JSON.stringify(doc2, null, 2)}\n\`\`\``,
          ),
        );
        await Promise.resolve();
      });
      expect(onApply).not.toHaveBeenCalled();
      expect(screen.queryByText(/Proposition IA #2/i)).toBeNull();
      view.unmount();
    }
  });

  it("AUI-5209 (P2) : cloisonne les brouillons de délégation par niveau et fait prévaloir la demande explicite de niveau", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_A,
              project_id: PROJ_A,
              title: "Mission Active",
              state: "active",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        ListAgents: okQuery({ items: [], next_cursor: null }),
        SearchRoles: okQuery({ items: [], next_cursor: null }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
        GetOverview: okQuery({ pending_tasks: [] }),
        ListInvocations: okQuery({ items: [], next_cursor: null }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });

    const view = render(<AgentsSpace transport={transport} daemonReady />);

    // Organisation vide : cliquer « Ajouter un agent · N+2 », saisir un objectif
    const addN2Btn = await screen.findByRole("button", { name: "Ajouter un agent · N+2" });
    await user.click(addN2Btn);
    const levelSelectN2 = await screen.findByLabelText("Niveau de responsabilité");
    expect(levelSelectN2).toHaveValue("N+2");
    expect(screen.getByRole("heading", { name: "Organiser ce projet" })).toBeVisible();
    await user.type(screen.getByLabelText("Résultat attendu"), "Piloter la stratégie N+2");

    // Cliquer « Ajouter un agent · N » : le formulaire doit s’ouvrir au niveau N (jamais bloqué sur N+2)
    await user.click(screen.getByRole("button", { name: "Ajouter un agent · N" }));
    const levelSelectN = await screen.findByLabelText("Niveau de responsabilité");
    expect(levelSelectN).toHaveValue("N");
    expect(screen.getByRole("heading", { name: "Déléguer une mission" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer l’agent de niveau N" })).toBeVisible();
    expect(screen.getByLabelText("Résultat attendu")).toHaveValue("");

    // Saisir un brouillon N puis vérifier le retour vers N+2 et N + bascule mode AUI-4259
    await user.type(screen.getByLabelText("Résultat attendu"), "Exécuter le livrable N");
    await user.click(screen.getByRole("button", { name: "Ajouter un agent · N+2" }));
    expect(await screen.findByLabelText("Niveau de responsabilité")).toHaveValue("N+2");
    expect(screen.getByLabelText("Résultat attendu")).toHaveValue("Piloter la stratégie N+2");

    await user.click(screen.getByRole("button", { name: "Ajouter un agent · N" }));
    expect(await screen.findByLabelText("Niveau de responsabilité")).toHaveValue("N");
    expect(screen.getByLabelText("Résultat attendu")).toHaveValue("Exécuter le livrable N");

    // Bascule Depuis une tâche -> Déléguer un mandat : brouillon N intact (AUI-4259)
    await user.click(screen.getByRole("button", { name: "Depuis une tâche" }));
    await user.click(screen.getByRole("button", { name: "Déléguer un mandat" }));
    expect(await screen.findByLabelText("Niveau de responsabilité")).toHaveValue("N");
    expect(screen.getByLabelText("Résultat attendu")).toHaveValue("Exécuter le livrable N");
    view.unmount();

    // Garde directe sur AgentDelegationForm : initialLevel prévaut sur un brouillon d’un autre niveau
    render(
      <AgentDelegationForm
        transport={transport}
        projectId={PROJ_A}
        mission={{
          id: MISSION_A,
          projectId: PROJ_A,
          title: "Mission Active",
          state: "active",
          revision: 2,
          ownerRef: "user",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={makeMockCommand()}
        attempt={0}
        initialLevel="N"
        draft={{
          level: "N+2",
          bootstrap: true,
          parent: "",
          owner: "",
          role: "role-v1",
          objective: "Brouillon N+2 étranger",
          scope: "",
        }}
      />,
    );
    expect(screen.getByLabelText("Niveau de responsabilité")).toHaveValue("N");
    expect(screen.getByRole("heading", { name: "Déléguer une mission" })).toBeVisible();
    expect(screen.getByLabelText("Résultat attendu")).toHaveValue("");
  });

  it("AUI-5208 (P3) : n’affiche qu’une seule commande « Charger les missions suivantes » lorsqu’une mission demandée manque sur la 1re page", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", `/?agentTab=commands&mission=${MISSION_B}`);

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        ListMissions: (req: GuiQueryInput) =>
          req.payload.opaque_cursor === "m_p2"
            ? okQuery({
                items: [
                  {
                    mission_id: MISSION_B,
                    project_id: PROJ_A,
                    title: "Mission B (page 2)",
                    state: "active",
                    revision: 4,
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    mission_id: MISSION_A,
                    project_id: PROJ_A,
                    title: "Mission A (page 1)",
                    state: "active",
                    revision: 2,
                  },
                ],
                next_cursor: "m_p2",
              }),
        ListAgents: okQuery({ items: [], next_cursor: null }),
        ListInvocations: okQuery({ items: [], next_cursor: null }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });

    render(<AgentsSpace transport={transport} daemonReady />);
    const missionSection = await screen.findByRole("region", { name: "Commandes de mission" });
    const alert = await within(missionSection).findByTestId("missing-mission-alert");
    expect(alert).toHaveTextContent(MISSION_B);
    expect(alert).toHaveTextContent(/1 mission chargée/i);

    // Une SEULE commande « Charger les missions suivantes » dans tout le sélecteur
    const loadMoreButtons = within(missionSection).getAllByRole("button", {
      name: "Charger les missions suivantes",
    });
    expect(loadMoreButtons).toHaveLength(1);
    // Blocage AUI-4507 préservé
    expect(within(missionSection).getByRole("button", { name: "Pause mission" })).toBeDisabled();
    expect(within(missionSection).queryByTestId("agents-mission-command-target")).toBeNull();

    // Charger la page 2 résout MISSION_B et supprime l’alerte
    const singleLoadMoreBtn = loadMoreButtons[0];
    if (!singleLoadMoreBtn) throw new Error("Bouton attendu");
    await user.click(singleLoadMoreBtn);
    expect(
      await within(missionSection).findByTestId("agents-mission-command-target"),
    ).toHaveTextContent("Mission B (page 2)");
    expect(within(missionSection).queryByTestId("missing-mission-alert")).toBeNull();
    expect(within(missionSection).getByRole("button", { name: "Pause mission" })).toBeEnabled();
  });

  it("AUI-5211 (P2) : isole la confirmation de copie par reçu d’export, ignore les résolutions obsolètes et préserve AUI-4520", async () => {
    const user = userEvent.setup();
    let exportCalls = 0;
    const secondExportDeferred = deferred<CommandReceipt>();
    let thirdExportDeferred = deferred<CommandReceipt>();
    let secondCopyDeferred: ReturnType<typeof deferred<undefined>> | null = null;
    let clipboardMode: "ok" | "deferred" | "reject" = "ok";

    const writeTextMock = vi.fn<(text: string) => Promise<void>>(() => {
      if (clipboardMode === "reject") {
        return Promise.reject(new Error("Permission refusée"));
      }
      if (clipboardMode === "deferred") {
        secondCopyDeferred = deferred<undefined>();
        return secondCopyDeferred.promise.then(() => undefined);
      }
      return Promise.resolve();
    });

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListReports: okQuery({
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
        GetReportSnapshot: okQuery({
          report_id: REPORT_1,
          title: "Rapport hebdomadaire",
          scope: "project",
          status: "complete",
          sections: { outcome: { status: "complete", runs: { total: 2, succeeded: 2 } } },
          rows: [],
        }),
        SearchAutomations: okQuery({ items: [] }),
      },
      commands: {
        ExportReport: (req) => {
          exportCalls += 1;
          if (exportCalls === 1) {
            return okReceipt(req, {
              receipt_id: uuid(701),
              result_ref: "export:ref-1",
            });
          }
          if (exportCalls === 2) {
            return secondExportDeferred.promise;
          }
          return thirdExportDeferred.promise;
        },
      },
    });

    render(<ReportsSpace transport={transport} />);
    const exportBtn = await screen.findByRole("button", { name: "Exporter" });

    // 1er export -> reçu #1
    await user.click(exportBtn);
    const readyCard = await screen.findByTestId("report-export-ready");
    expect(readyCard).toHaveTextContent("export:ref-1");

    // Lancer un 2e export (en attente), puis copier la référence du 1er reçu pendant l’attente
    await user.click(exportBtn);
    await user.click(within(readyCard).getByRole("button", { name: "Copier la référence" }));
    expect(
      await within(readyCard).findByRole("button", { name: "Référence copiée" }),
    ).toBeVisible();
    expect(writeTextMock).toHaveBeenCalledWith("export:ref-1");

    // Arrivée du 2e reçu : le bouton DOIT revenir à « Copier la référence » (aucune confirmation héritée)
    const secondReq = transport.commands("ExportReport")[1]?.request;
    if (!secondReq) throw new Error("2e commande ExportReport absente");
    await act(async () => {
      secondExportDeferred.resolve(
        okReceipt(secondReq, { receipt_id: uuid(702), result_ref: "export:ref-2" }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("report-export-ready")).toHaveTextContent("export:ref-2");
    });
    expect(
      within(screen.getByTestId("report-export-ready")).getByRole("button", {
        name: "Copier la référence",
      }),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("report-export-ready")).queryByRole("button", {
        name: "Référence copiée",
      }),
    ).toBeNull();

    // Copie différée sur le 2e reçu résolue APRÈS l’arrivée du 3e reçu -> doit être ignorée
    await waitFor(() => {
      expect(exportBtn).toBeEnabled();
    });
    clipboardMode = "deferred";
    await user.click(
      within(screen.getByTestId("report-export-ready")).getByRole("button", {
        name: "Copier la référence",
      }),
    );
    thirdExportDeferred = deferred<CommandReceipt>();
    await user.click(exportBtn);
    const thirdReq = transport.commands("ExportReport")[2]?.request;
    if (!thirdReq) throw new Error("3e commande ExportReport absente");
    await act(async () => {
      thirdExportDeferred.resolve(
        okReceipt(thirdReq, { receipt_id: uuid(703), result_ref: "export:ref-3" }),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("report-export-ready")).toHaveTextContent("export:ref-3");
    });
    // Résoudre tardivement la copie du reçu #2
    await act(async () => {
      secondCopyDeferred?.resolve(undefined);
      await Promise.resolve();
    });
    expect(
      within(screen.getByTestId("report-export-ready")).getByRole("button", {
        name: "Copier la référence",
      }),
    ).toBeVisible();

    // AUI-4520 préservé : rejet de copie sur le reçu actif affiche l’alerte et le champ manuel
    clipboardMode = "reject";
    await user.click(
      within(screen.getByTestId("report-export-ready")).getByRole("button", {
        name: "Copier la référence",
      }),
    );
    const copyError = await screen.findByTestId("report-export-copy-error");
    expect(copyError).toBeVisible();
    expect(copyError).toHaveTextContent(/Copie automatique refusée/i);
    expect(
      within(copyError).getByLabelText("Référence d’export à copier manuellement"),
    ).toHaveValue("export:ref-3");
  });

  it("AUI-5210 (P3) : efface l’avis de succès lors d’un échec ultérieur du secours local (succès→échec et échec→succès) tout en préservant AUI-3085", async () => {
    const user = userEvent.setup();
    let allowDownload = true;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      if (!allowDownload) {
        throw new Error("Téléchargement bloqué");
      }
      return "blob:local-fallback";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListReports: okQuery({
          items: [
            {
              report_id: REPORT_1,
              title: "Rapport secours local",
              scope: "project",
              status: "complete",
              format: "markdown",
              revision: 1,
              created_at_ms: 1796895000000,
            },
          ],
        }),
        GetReportSnapshot: okQuery({
          report_id: REPORT_1,
          title: "Rapport secours local",
          scope: "project",
          status: "complete",
          sections: { outcome: { status: "complete", runs: { total: 1, succeeded: 1 } } },
          rows: [],
        }),
        SearchAutomations: okQuery({ items: [] }),
        ReadArtifact: () => Promise.reject(new Error("Artéfact indisponible")),
      },
      commands: {
        ExportReport: (req) => okReceipt(req, { result_ref: "export:ref-5210" }),
      },
    });

    render(<ReportsSpace transport={transport} />);
    await user.click(await screen.findByRole("button", { name: "Exporter" }));
    const readyCard = await screen.findByTestId("report-export-ready");

    // Déclencher l’offre de secours local via l’échec de lecture distante
    await user.click(
      within(readyCard).getByRole("button", { name: "Télécharger le document exporté" }),
    );
    const fallbackBtn = await screen.findByTestId("report-export-local-fallback");

    // 1. Succès du secours local : avis présent, erreur effacée
    allowDownload = true;
    await user.click(fallbackBtn);
    expect(await screen.findByTestId("report-export-download-notice")).toBeVisible();
    expect(screen.queryByTestId("report-export-download-error")).toBeNull();

    // 2. Suite succès -> échec : erreur AUI-3085 affichée ET avis de succès effacé (jamais simultanés)
    allowDownload = false;
    await user.click(fallbackBtn);
    expect(await screen.findByTestId("report-export-download-error")).toHaveTextContent(
      /n’a pas pu lancer le téléchargement/i,
    );
    expect(screen.queryByTestId("report-export-download-notice")).toBeNull();

    // 3. Suite échec -> succès : avis de succès rétabli ET erreur effacée
    allowDownload = true;
    await user.click(fallbackBtn);
    expect(await screen.findByTestId("report-export-download-notice")).toBeVisible();
    expect(screen.queryByTestId("report-export-download-error")).toBeNull();
  });

  it("AUI-5213 (P2) : pagine SearchEvents dans les deux sélecteurs d’observations, déduplique, réserve le message d’absence à !nextCursor et reprend après erreur de 2e page", async () => {
    const user = userEvent.setup();
    let page2FailedOnce = false;

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListProcesses: okQuery({ items: [] }),
        InspectRecovery: okQuery({
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJ_A,
              state: "outcome_unknown",
              classification: "external_effect",
              reason: "Action incertaine paginée",
              revision: 2,
            },
          ],
        }),
        SearchEvents: ({ payload }) => {
          expect(payload.event_type).toBe("ObservationRecorded");
          expect(payload.query).toBe(ACTION_A);
          const cursor = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : null;
          if (!cursor) {
            // 1re page filtrée vide pour ACTION_A mais avec un curseur suivant
            return okQuery({
              items: [
                {
                  event_id: OBS_OTHER,
                  aggregate_id: OBS_OTHER,
                  event_type: "ObservationRecorded",
                  occurred_at: DATE,
                  payload: {
                    observation_id: OBS_OTHER,
                    evidence_id: OBS_OTHER,
                    action_id: ACTION_B,
                    summary: "Autre action hors cible",
                  },
                },
              ],
              next_cursor: "obs-p2",
            });
          }
          if (cursor === "obs-p2") {
            if (!page2FailedOnce) {
              page2FailedOnce = true;
              return Promise.reject(new Error("Erreur transitoire page 2"));
            }
            return okQuery({
              items: [
                {
                  event_id: OBS_A1,
                  aggregate_id: OBS_A1,
                  event_type: "ObservationRecorded",
                  occurred_at: DATE,
                  payload: {
                    observation_id: OBS_A1,
                    evidence_id: OBS_A1,
                    action_id: ACTION_A,
                    summary: "Preuve page 2",
                  },
                },
              ],
              next_cursor: "obs-p3",
            });
          }
          // Page 3 avec doublon OBS_A1 + nouvelle OBS_A2 et fin de pagination
          return okQuery({
            items: [
              {
                event_id: OBS_A1,
                aggregate_id: OBS_A1,
                event_type: "ObservationRecorded",
                occurred_at: DATE,
                payload: {
                  observation_id: OBS_A1,
                  evidence_id: OBS_A1,
                  action_id: ACTION_A,
                  summary: "Preuve page 2 (doublon)",
                },
              },
              {
                event_id: OBS_A2,
                aggregate_id: OBS_A2,
                event_type: "ObservationRecorded",
                occurred_at: DATE,
                payload: {
                  observation_id: OBS_A2,
                  evidence_id: OBS_A2,
                  action_id: ACTION_A,
                  summary: "Preuve page 3",
                },
              },
            ],
            next_cursor: null,
          });
        },
      },
    });

    render(<TerminalsSpace transport={transport} />);
    await screen.findByText(/Action incertaine paginée/i);
    await user.click(screen.getByText(/Actions à réconcilier/i, { selector: "summary" }));

    // Ouvrir les deux sélecteurs d’observations
    await user.selectOptions(screen.getByLabelText("Issue constatée"), "confirmed_success");
    await user.selectOptions(
      screen.getByLabelText("Décision humaine"),
      "external_effect_confirmed_by_evidence",
    );

    const reconcilePicker = await screen.findByTestId("reconcile-evidence-picker");
    const resolvePicker = await screen.findByTestId("resolve-evidence-picker");

    // 1re page filtrée vide mais next_cursor présent -> pas de message d’absence définitif
    await user.click(within(reconcilePicker).getByRole("button", { name: /Afficher les choix/i }));
    expect(
      await screen.findByText(/Aucune observation correspondante sur les pages chargées/i),
    ).toBeVisible();
    expect(screen.queryByText(/Aucune observation enregistrée pour cette action/i)).toBeNull();
    await user.keyboard("{Escape}");
    expect(
      within(reconcilePicker).getByRole("button", { name: "Charger plus d’observations" }),
    ).toBeVisible();
    expect(
      within(resolvePicker).getByRole("button", { name: "Charger plus d’observations" }),
    ).toBeVisible();

    // 1er essai page 2 en échec -> alerte visible et curseur conservé
    await user.click(
      within(reconcilePicker).getByRole("button", { name: "Charger plus d’observations" }),
    );
    expect(await screen.findByTestId("reconcile-evidence-page-error")).toBeVisible();
    expect(await screen.findByTestId("resolve-evidence-page-error")).toBeVisible();

    // Reprise page 2 : envoie bien opaque_cursor: "obs-p2" sans répéter la 1re page
    await user.click(
      within(reconcilePicker).getByRole("button", { name: "Charger plus d’observations" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("reconcile-evidence-page-error")).toBeNull();
      expect(
        within(reconcilePicker).getByTestId("reconcile-evidence-pagination"),
      ).toHaveTextContent(/1 observation chargée/i);
    });

    // Chargement page 3 depuis le 2e sélecteur (décision humaine) -> cumul sans doublon et fin de pagination
    await user.click(
      within(resolvePicker).getByRole("button", { name: "Charger plus d’observations" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("reconcile-evidence-pagination")).toBeNull();
      expect(screen.queryByTestId("resolve-evidence-pagination")).toBeNull();
    });

    // Vérifier la présence unique des 2 preuves (OBS_A1 dédupliquée + OBS_A2) dans le sélecteur
    await user.click(within(resolvePicker).getByRole("button", { name: /Afficher les choix/i }));
    expect(await screen.findAllByRole("option", { name: /Preuve page 2/i })).toHaveLength(1);
    expect(screen.getAllByRole("option", { name: /Preuve page 3/i })).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /Autre action hors cible/i })).toBeNull();

    // Vérifier les curseurs transmis (page 1 sans curseur, puis obs-p2 x2, puis obs-p3)
    const cursors = transport
      .queries("SearchEvents")
      .map((call) => call.request.payload.opaque_cursor ?? null);
    expect(cursors).toEqual([null, "obs-p2", "obs-p2", "obs-p3"]);

    // Cas épuisé (!nextCursor et 0 observation) : affiche bien le message d’absence définitif
    await user.keyboard("{Escape}");
    const exhaustedTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListProcesses: okQuery({ items: [] }),
        InspectRecovery: okQuery({
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJ_A,
              state: "outcome_unknown",
              classification: "external_effect",
              reason: "Action sans aucune observation",
              revision: 3,
            },
          ],
        }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });
    const exhaustedView = render(<TerminalsSpace transport={exhaustedTransport} />);
    await within(exhaustedView.container).findByText(/Action sans aucune observation/i);
    await user.click(
      within(exhaustedView.container).getByText(/Actions à réconcilier/i, { selector: "summary" }),
    );
    await user.selectOptions(
      within(exhaustedView.container).getByLabelText("Issue constatée"),
      "confirmed_success",
    );
    const exhaustedPicker = await within(exhaustedView.container).findByTestId(
      "reconcile-evidence-picker",
    );
    await user.click(within(exhaustedPicker).getByRole("button", { name: /Afficher les choix/i }));
    expect(
      await screen.findByText(/Aucune observation enregistrée pour cette action/i),
    ).toBeVisible();
    expect(within(exhaustedPicker).queryByTestId("reconcile-evidence-pagination")).toBeNull();
    exhaustedView.unmount();
  });

  it("AUI-4743 (P2) : rejoue proprement après un 2e resize survenu pendant l’écriture et préserve une dernière ligne sans saut final", () => {
    const getComputedStyleOrig = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      if (element.classList.contains("xterm-host")) {
        const style = getComputedStyleOrig(element);
        style.fontSize = xtermMock.fontSize;
        style.fontFamily = '"Courier New", monospace';
        style.lineHeight = "21px";
        style.paddingLeft = "8px";
        style.paddingRight = "8px";
        return style;
      }
      return getComputedStyleOrig(element);
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("xterm-host") ? xtermMock.width : 0;
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          xtermMock.resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );

    const terminalProjection: TerminalProjection = {
      processRunUuid: PROC_A,
      terminalId: TERM_A,
      projectId: PROJ_A,
      worktree: "/projets/a",
      leaseId: uuid(610),
      fence: 1,
      controlRevision: 1,
      nextInputSeq: 1,
      attached: true,
      initialLines: ["ligne 1", "derniere ligne sans saut final"],
    };

    const projectContextValue = {
      projectId: PROJ_A,
      setProjectId: () => {},
      workspace: null,
    };

    const { rerender } = render(
      <ProjectContext.Provider value={projectContextValue}>
        <TerminalPanel terminal={terminalProjection} transport={new FixtureTransport()} />
      </ProjectContext.Provider>,
    );

    const instance = xtermMock.instances[0];
    if (!instance) throw new Error("Instance xterm absente");
    const expectedText = "ligne 1\r\nderniere ligne sans saut final";
    expect(instance.write).toHaveBeenCalledWith(expectedText, expect.any(Function));

    // Différer les écritures : 1er resize déclenche un replay en cours d’écriture
    xtermMock.deferWrites = true;
    act(() => {
      xtermMock.width = 180;
      xtermMock.resize();
    });
    expect(instance.cols).toBe(18);
    expect(instance.reset).toHaveBeenCalledTimes(1);
    expect(xtermMock.pendingWrites).toHaveLength(1);

    // 2e changement de largeur PENDANT que l’écriture du 1er replay est encore en vol
    act(() => {
      xtermMock.width = 360;
      xtermMock.resize();
    });
    expect(instance.cols).toBe(38);
    // Pas de 2e write concurrent tant que le 1er n’est pas achevé
    expect(xtermMock.pendingWrites).toHaveLength(1);

    // Achever le 1er replay -> le 2e resize différé DOIT aussitôt lancer un reset + write complet à 38 colonnes
    act(() => {
      const firstDone = xtermMock.pendingWrites.shift();
      firstDone?.();
    });
    expect(instance.reset).toHaveBeenCalledTimes(2);
    expect(instance.write).toHaveBeenLastCalledWith(expectedText, expect.any(Function));
    expect(xtermMock.pendingWrites).toHaveLength(1);

    // Achever le 2e replay -> aucune boucle supplémentaire
    act(() => {
      const secondDone = xtermMock.pendingWrites.shift();
      secondDone?.();
    });
    expect(xtermMock.pendingWrites).toHaveLength(0);
    expect(instance.reset).toHaveBeenCalledTimes(2);

    // Vérifier aussi un resize pendant une écriture incrémentale + arrivée d’une nouvelle ligne sans \n
    rerender(
      <ProjectContext.Provider value={projectContextValue}>
        <TerminalPanel
          terminal={{
            ...terminalProjection,
            initialLines: ["ligne 1", "derniere ligne sans saut final", "suite sans saut"],
          }}
          transport={new FixtureTransport()}
        />
      </ProjectContext.Provider>,
    );
    expect(xtermMock.pendingWrites).toHaveLength(1);
    // Resize pendant l’écriture incrémentale
    act(() => {
      xtermMock.width = 240;
      xtermMock.resize();
    });
    expect(instance.cols).toBe(24);
    // Fin de l’écriture incrémentale -> déclenche un reset + réinjection complète avec la nouvelle ligne
    act(() => {
      const appendDone = xtermMock.pendingWrites.shift();
      appendDone?.();
    });
    expect(instance.reset).toHaveBeenCalledTimes(3);
    expect(instance.write).toHaveBeenLastCalledWith(
      "ligne 1\r\nderniere ligne sans saut final\r\nsuite sans saut",
      expect.any(Function),
    );
    act(() => {
      const finalReplayDone = xtermMock.pendingWrites.shift();
      finalReplayDone?.();
    });
    expect(xtermMock.pendingWrites).toHaveLength(0);
  });
});
