// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentGovernanceActions } from "../components/AgentGovernanceActions";
import { AgentReassignmentForm } from "../components/AgentReassignmentForm";
import { AgentTreePanel } from "../components/AgentTreePanel";
import { HierarchyDiagram } from "../components/HierarchyDiagram";
import { HierarchyInspector } from "../components/HierarchyInspector";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { InspectorPanel } from "../components/InspectorPanel";
import { TimelinePanel } from "../components/TimelinePanel";
import type { HierarchyAgent } from "../components/hierarchyData";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  AgentNode,
  CommandReceipt,
  EventEnvelope,
  QueryResponse,
  TimelineEventItem,
} from "../ipc/types";
import { AgentCreationForm } from "../spaces/AgentCreationForm";
import { AgentDelegationForm } from "../spaces/AgentDelegationForm";
import { AgentsSpace } from "../spaces/AgentsSpace";
import type { useSpaceCommand } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJECT_A = uuid(10);
const PROJECT_B = uuid(20);
const MISSION_A = uuid(100);
const MISSION_B = uuid(101);
const STREAM_ID = uuid(900);
const AGENT_1 = uuid(201);
const AGENT_2 = uuid(202);
const AGENT_3 = uuid(203);
const INV_A = uuid(301);
const INV_B = uuid(302);
const ROLE_1 = uuid(401);
const ROLE_2 = uuid(402);
const TASK_OLD_A = uuid(501);
const DATE = "2026-12-20T10:00:00Z";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: uuid(999),
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(
  commandId: string,
  aggregateId: string,
  state: CommandReceipt["state"] = "completed",
  revision = 2,
): CommandReceipt {
  return {
    receipt_id: STREAM_ID,
    command_id: commandId,
    aggregate_id: aggregateId,
    state,
    new_revision: revision,
    accepted_at: DATE,
    operation_id: null,
    event_cursor: { stream_id: STREAM_ID, sequence: 10 },
  };
}

function makeAgentNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: AGENT_1,
    name: "Agent Alpha",
    level: "N",
    role: "Exécutant",
    logicalState: "active",
    invocationState: "idle",
    model: "claude-haiku-5-5",
    parentId: null,
    depth: 0,
    hasChildren: false,
    blockedReason: null,
    ...overrides,
  };
}

function makeHierarchyAgent(overrides: Partial<HierarchyAgent> = {}): HierarchyAgent {
  return {
    node: makeAgentNode(),
    name: "Agent Alpha",
    projectId: PROJECT_A,
    revision: 3,
    roleVersionId: ROLE_1,
    governance: null,
    globalGovernance: null,
    ...overrides,
  };
}

function makeEnvelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    event_id: uuid(701),
    stream_id: STREAM_ID,
    sequence: 1,
    event_type: "RunCreated",
    schema_version: 1,
    occurred_at: DATE,
    recorded_at: DATE,
    project_id: PROJECT_A,
    aggregate_id: PROJECT_A,
    aggregate_revision: 1,
    actor_ref: "operator",
    correlation_id: PROJECT_A,
    command_id: PROJECT_A,
    causation: { kind: "command", id: PROJECT_A },
    payload_hash: `sha256:${"a".repeat(64)}`,
    payload: {},
    sensitivity: "project",
    ...overrides,
  };
}

function makeTimelineItem(overrides: Partial<TimelineEventItem> = {}): TimelineEventItem {
  const envelope = overrides.envelope ?? makeEnvelope();
  return {
    envelope,
    severity: "info",
    summary: `#${String(envelope.sequence)} ${envelope.event_type} — ${envelope.aggregate_id}`,
    ...overrides,
  };
}

function makeMockCommand(): ReturnType<typeof useSpaceCommand> & {
  submitSpy: ReturnType<typeof vi.fn>;
} {
  const submitSpy = vi.fn().mockResolvedValue(undefined);
  return {
    state: { kind: "idle" },
    submit: submitSpy,
    submitReceipt: vi.fn().mockResolvedValue(null),
    retryPreserved: vi.fn().mockResolvedValue(undefined),
    inspectReceipt: vi.fn().mockResolvedValue(undefined),
    submitSpy,
  };
}

const OPERATOR_RUNTIME: RuntimeContextValue = {
  runtimeMode: "web",
  remoteSession: null,
  persistentWorkspace: null,
  allowLocalApiKeys: true,
  hasNativeSecretChannel: false,
  hasAifmConfigured: false,
  localOnlyEnforced: false,
  sseConnected: true,
  openProviderWizard: () => {},
  openWorkflowWizard: () => {},
  openQuickModelSwitch: () => {},
  openSecurityGuard: () => {},
  openDiffWorkspace: () => {},
  openTerminalActivity: () => {},
};

const READ_ONLY_RUNTIME: RuntimeContextValue = {
  ...OPERATOR_RUNTIME,
  remoteSession: {
    auth_mode: "oidc",
    authenticated: true,
    actor_label: "viewer@example.com",
    display_name: "Lecteur",
    read_only: true,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    capabilities: {
      secret_write_only: true,
      remote_oauth: false,
    },
  },
};

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("M309 Shard 06 — InspectorPanel (AUI-0714, AUI-2879)", () => {
  it("AUI-0714 : n’affiche pas Opérationnel pour un agent en erreur, bloqué sans motif ou retiré", () => {
    const { rerender } = render(
      <InspectorPanel
        selectedAgent={makeAgentNode({ logicalState: "error", blockedReason: null })}
        selectedEvent={null}
      />,
    );
    expect(screen.getByTestId("inspector-agent")).not.toHaveTextContent("Opérationnel");
    expect(screen.getByTestId("inspector-agent")).toHaveTextContent(
      "En erreur (aucun motif de blocage renseigné)",
    );

    rerender(
      <InspectorPanel
        selectedAgent={makeAgentNode({ logicalState: "blocked", blockedReason: null })}
        selectedEvent={null}
      />,
    );
    expect(screen.getByTestId("inspector-agent")).toHaveTextContent(
      "Bloqué (aucun motif de blocage renseigné)",
    );

    rerender(
      <InspectorPanel
        selectedAgent={makeAgentNode({ logicalState: "retired", blockedReason: null })}
        selectedEvent={null}
      />,
    );
    expect(screen.getByTestId("inspector-agent")).toHaveTextContent("Statut : Retiré");

    rerender(
      <InspectorPanel
        selectedAgent={makeAgentNode({ logicalState: "active", blockedReason: null })}
        selectedEvent={null}
      />,
    );
    expect(screen.getByTestId("inspector-agent")).toHaveTextContent("Statut : Opérationnel");
  });

  it("AUI-2879 : traduit SkillDraftCreated comme le journal et garde le type brut sous Type technique", () => {
    const skillDraftEvent = makeTimelineItem({
      envelope: makeEnvelope({ event_type: "SkillDraftCreated" }),
    });
    const { rerender } = render(
      <InspectorPanel selectedAgent={null} selectedEvent={skillDraftEvent} />,
    );
    const eventBox = screen.getByTestId("inspector-event");
    expect(eventBox).toHaveTextContent("Type : Brouillon de compétence créé");
    expect(eventBox).toHaveTextContent("SkillDraftCreated");

    const unknownEvent = makeTimelineItem({
      envelope: makeEnvelope({ event_type: "InternalCustomHookFired" }),
    });
    rerender(<InspectorPanel selectedAgent={null} selectedEvent={unknownEvent} />);
    expect(screen.getByTestId("inspector-event")).toHaveTextContent("Type : Événement du projet");
    expect(screen.getByTestId("inspector-event")).toHaveTextContent("InternalCustomHookFired");
  });
});

describe("M309 Shard 06 — AgentGovernanceActions (AUI-0851, AUI-0852, AUI-3069)", () => {
  it("AUI-0851 : verrouille le formulaire en lecture seule tout en laissant l’état consultable", () => {
    const command = makeMockCommand();
    render(
      <RuntimeContext.Provider value={READ_ONLY_RUNTIME}>
        <AgentGovernanceActions
          agentId={AGENT_1}
          agentName="Agent Alpha"
          governance={{
            status: "active",
            scopeKind: "project",
            scopeId: PROJECT_A,
            revision: 2,
            reason: null,
            guardPropagationState: "local_only",
          }}
          globalGovernance={null}
          command={command}
          fresh
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByText(/Actif · Ce projet/)).toBeVisible();
    expect(screen.getByLabelText("Motif de la modification d’accès")).toBeDisabled();
    expect(screen.getByTestId("agent-governance-actions-btn-suspendre-cet-agent")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" })).toBeDisabled();
    expect(screen.getByText(/Session en lecture seule/)).toBeVisible();
  });

  it("AUI-0852 : traduit local_only, propagated, unnegotiated_warning et toute valeur inconnue", () => {
    const command = makeMockCommand();
    const cases = [
      ["local_only", /locale uniquement \(aucun garde externe actif\)/],
      ["propagated", /propagée au garde externe/],
      ["unnegotiated_warning", /propagation non négociée avec le garde distant/],
      ["unexpected_state_xyz", /état de propagation non reconnu/],
    ] as const;

    for (const [state, expected] of cases) {
      const { unmount } = render(
        <AgentGovernanceActions
          agentId={AGENT_1}
          governance={{
            status: "suspended",
            scopeKind: "project",
            scopeId: PROJECT_A,
            revision: 3,
            reason: "Audit",
            guardPropagationState: state,
          }}
          globalGovernance={null}
          command={command}
          fresh
        />,
      );
      expect(screen.getByText(expected)).toBeVisible();
      expect(screen.queryByText(new RegExp(state))).toBeNull();
      unmount();
    }
  });

  it("AUI-3069 : inclut l’identité distinctive et la portée dans la confirmation de révocation", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    const { rerender } = render(
      <AgentGovernanceActions
        agentId="11111111-0000-4000-8000-000000000001"
        agentName="Exécutant 1"
        governance={{
          status: "active",
          scopeKind: "project",
          scopeId: PROJECT_A,
          revision: 2,
          reason: null,
          guardPropagationState: null,
        }}
        globalGovernance={null}
        command={command}
        fresh
      />,
    );
    await user.type(screen.getByLabelText("Motif de la modification d’accès"), "Incident");
    await user.click(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" }));
    const dialog1 = screen.getByTestId("agent-revoke-confirm");
    expect(dialog1).toHaveTextContent("Exécutant 1 (11111111)");
    expect(dialog1).toHaveTextContent("dans ce projet");
    await user.click(within(dialog1).getByRole("button", { name: "Annuler" }));
    expect(command.submitSpy).not.toHaveBeenCalled();

    rerender(
      <AgentGovernanceActions
        agentId="22222222-0000-4000-8000-000000000002"
        agentName="Exécutant 1"
        governance={{
          status: "active",
          scopeKind: "global",
          scopeId: "global",
          revision: 2,
          reason: null,
          guardPropagationState: null,
        }}
        globalGovernance={null}
        command={command}
        fresh
      />,
    );
    await user.click(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" }));
    const dialog2 = screen.getByTestId("agent-revoke-confirm");
    expect(dialog2).toHaveTextContent("Exécutant 1 (22222222)");
    expect(dialog2).toHaveTextContent("dans tous les projets");
  });
});

describe("M309 Shard 06 — AgentReassignmentForm (AUI-0853, AUI-0854, AUI-3070, AUI-3071)", () => {
  it("AUI-3071 & AUI-0853 : omet aria-controls quand replié et pagine les missions de destination", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        ListMissions: ({ payload }) =>
          payload.opaque_cursor === "cursor-p2"
            ? okQuery({
                items: [
                  {
                    mission_id: MISSION_B,
                    project_id: PROJECT_A,
                    title: "Mission Page 2",
                    state: "active",
                    revision: 2,
                  },
                ],
              })
            : okQuery({
                items: [
                  {
                    mission_id: MISSION_A,
                    project_id: PROJECT_A,
                    title: "Mission Page 1",
                    state: "active",
                    revision: 1,
                  },
                ],
                next_cursor: "cursor-p2",
              }),
      },
    });
    render(
      <AgentReassignmentForm
        transport={transport}
        projectId={PROJECT_A}
        agentId={AGENT_1}
        revision={4}
        attempt={0}
        disabled={false}
        command={command}
        refresh={() => {}}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Préparer une réaffectation" });
    expect(toggle).not.toHaveAttribute("aria-controls");
    await user.click(toggle);
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    expect(document.getElementById(panelId ?? "")).not.toBeNull();

    await user.click(await screen.findByRole("button", { name: "Charger les missions suivantes" }));
    await user.click(screen.getByRole("button", { name: /Afficher les choix/ }));
    await user.click(await screen.findByRole("option", { name: /Mission Page 2/ }));
    expect(screen.getByRole("button", { name: "Réaffecter au point sûr" })).toBeEnabled();
  });

  it("AUI-0854 & AUI-3070 : bloque en lecture seule et distingue erreur de chargement après previousData", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    let fail = false;
    const transport = new FixtureTransport({
      queries: {
        ListMissions: () => {
          if (fail) throw new Error("IPC down");
          return okQuery({
            items: [
              {
                mission_id: MISSION_A,
                project_id: PROJECT_A,
                title: "Mission Initiale",
                state: "active",
                revision: 1,
              },
            ],
          });
        },
      },
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={READ_ONLY_RUNTIME}>
        <AgentReassignmentForm
          transport={transport}
          projectId={PROJECT_A}
          agentId={AGENT_1}
          revision={4}
          attempt={0}
          disabled={false}
          command={command}
          refresh={() => {}}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Préparer une réaffectation" })).toBeDisabled();
    expect(screen.getByText(/session lecture seule/i)).toBeVisible();
    unmount();

    const view = render(
      <AgentReassignmentForm
        transport={transport}
        projectId={PROJECT_A}
        agentId={AGENT_1}
        revision={4}
        attempt={0}
        disabled={false}
        command={command}
        refresh={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Préparer une réaffectation" }));
    await screen.findByRole("button", { name: "Réaffecter au point sûr" });
    fail = true;
    view.rerender(
      <AgentReassignmentForm
        transport={transport}
        projectId={PROJECT_A}
        agentId={AGENT_1}
        revision={4}
        attempt={1}
        disabled={false}
        command={command}
        refresh={() => {}}
      />,
    );
    expect(
      await screen.findByText(/La lecture des missions de destination a échoué/i),
    ).toBeVisible();
    expect(screen.queryByText(/Chargement des missions de destination en cours/)).toBeNull();
  });
});

describe("M309 Shard 06 — AgentTreePanel (AUI-0855, AUI-0856, AUI-0857, AUI-3072, AUI-3073)", () => {
  it("AUI-0855, AUI-0856 & AUI-0857 : replie sous filtre, annonce filtre vide et garde un seul arrêt Tab", async () => {
    const user = userEvent.setup();
    const parent = makeAgentNode({
      id: AGENT_1,
      name: "Equipe Alpha",
      level: "N+1",
      hasChildren: true,
      depth: 0,
    });
    const child = makeAgentNode({
      id: AGENT_2,
      name: "Worker Alpha",
      level: "N",
      parentId: AGENT_1,
      hasChildren: false,
      depth: 1,
    });
    render(
      <AgentTreePanel
        agents={[parent, child]}
        pool={null}
        selectedAgentId={AGENT_1}
        onSelectAgent={() => {}}
      />,
    );

    // AUI-0857: exactly one tabbable element inside [role="tree"]
    const tree = screen.getByRole("tree");
    const tabbables = Array.from(tree.querySelectorAll<HTMLElement>("[tabindex], button")).filter(
      (el) => el.tabIndex >= 0,
    );
    expect(tabbables).toHaveLength(1);

    // AUI-0855: filter matches both parent & child; collapsing parent hides child
    const filter = screen.getByTestId("agent-filter-input");
    await user.type(filter, "Alpha");
    expect(screen.getByTestId(`agent-row-${AGENT_2}`)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Replier Equipe Alpha" }));
    expect(screen.queryByTestId(`agent-row-${AGENT_2}`)).toBeNull();
    expect(screen.getByTestId(`agent-row-${AGENT_1}`)).toHaveAttribute("aria-expanded", "false");

    // AUI-0856: unmatched filter announces empty state
    await user.clear(filter);
    await user.type(filter, "IntrouvableXYZ");
    expect(screen.getByTestId("agents-filter-empty-state")).toBeVisible();
  });

  it("AUI-3072 & AUI-3073 : conserve un point d’entrée clavier même quand la sélection est hors fenêtre", () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      makeAgentNode({ id: uuid(1000 + i), name: `Agent ${String(i)}`, depth: 0 }),
    );
    render(
      <AgentTreePanel
        agents={many}
        pool={null}
        selectedAgentId={many[119]?.id ?? null}
        onSelectAgent={() => {}}
      />,
    );
    const tree = screen.getByRole("tree");
    const tabbableTreeItems = Array.from(
      tree.querySelectorAll<HTMLElement>("[role='treeitem']"),
    ).filter((el) => el.tabIndex === 0);
    expect(tabbableTreeItems).toHaveLength(1);
  });
});

describe("M309 Shard 06 — HierarchyDiagram (AUI-0858, AUI-0859)", () => {
  it("AUI-0858 & AUI-0859 : relie état/mission/blocage dans aria-describedby et sépare surbrillance de aria-pressed", () => {
    const active = makeHierarchyAgent({
      node: makeAgentNode({ id: AGENT_1, name: "Agent Duo", logicalState: "active" }),
      name: "Agent Duo",
    });
    const blocked = makeHierarchyAgent({
      node: makeAgentNode({
        id: AGENT_2,
        name: "Agent Duo",
        logicalState: "blocked",
        blockedReason: "Quota dépassé",
        parentId: AGENT_1,
      }),
      name: "Agent Duo",
    });
    render(
      <HierarchyDiagram
        agents={[active, blocked]}
        selected={null}
        highlightedIds={[AGENT_1, AGENT_2]}
        mission={{
          id: MISSION_A,
          projectId: PROJECT_A,
          title: "Mission Critique",
          state: "active",
          revision: 1,
          leaderAgentId: AGENT_1,
          ownerAgentId: AGENT_2,
        }}
        onSelect={() => {}}
      />,
    );
    const cards = screen.getAllByRole("button", { name: "Inspecter Agent Duo — N" });
    expect(cards).toHaveLength(2);
    const [cardActive, cardBlocked] = cards;
    expect(cardActive).toHaveAccessibleDescription(/Actif/);
    expect(cardActive).toHaveAccessibleDescription(/Mission Critique/);
    expect(cardBlocked).toHaveAccessibleDescription(/Bloqué/);
    expect(cardBlocked).toHaveAccessibleDescription(/Quota dépassé/);
    // AUI-0859: event highlight sets data-highlighted="true" without lying via aria-pressed
    expect(cardActive).toHaveAttribute("data-highlighted", "true");
    expect(cardActive).toHaveAttribute("aria-pressed", "false");
    expect(cardBlocked).toHaveAttribute("data-highlighted", "true");
    expect(cardBlocked).toHaveAttribute("aria-pressed", "false");
  });
});

describe("M309 Shard 06 — HierarchyInspector (AUI-1020 P1, AUI-1018, AUI-1019, AUI-1021, AUI-1022, AUI-3094)", () => {
  it("AUI-1020 (P1) : exige confirmation avant RequestInterruption sans double envoi", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        GetAgent: okQuery({ agent_id: AGENT_1, project_id: PROJECT_A, revision: 2 }),
        ListInvocations: okQuery({
          items: [
            {
              invocation_id: INV_A,
              agent_id: AGENT_1,
              state: "running",
              revision: 5,
            },
          ],
        }),
        DiscoverTerminals: okQuery({ items: [] }),
      },
    });
    render(
      <HierarchyInspector
        transport={transport}
        agent={makeHierarchyAgent()}
        parent={null}
        event={null}
        recentEvents={[]}
        mission={null}
        attempt={0}
        demo={false}
        rolePolicyReader={null}
        command={command}
        freshAgents
        feedback={null}
        onClose={() => {}}
        onRefresh={() => {}}
        onOpenActivity={undefined}
        onOpenTerminal={undefined}
        onOpenRun={undefined}
        onOpenDecision={undefined}
        onSelectEvent={() => {}}
      />,
    );
    const interruptBtn = await screen.findByRole("button", { name: "Interrompre" });
    await user.click(interruptBtn);
    expect(command.submitSpy).not.toHaveBeenCalled();

    const dialog = screen.getByTestId("hierarchy-interrupt-confirm");
    expect(dialog).toHaveTextContent(INV_A.slice(0, 8));
    expect(dialog).toHaveTextContent("Agent Alpha");

    // Cancel sends nothing
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(command.submitSpy).not.toHaveBeenCalled();

    // Confirm sends exactly once
    await user.click(interruptBtn);
    await user.click(screen.getByRole("button", { name: "Confirmer l’interruption" }));
    expect(command.submitSpy).toHaveBeenCalledTimes(1);
    expect(command.submitSpy).toHaveBeenCalledWith(
      "RequestInterruption",
      expect.objectContaining({ aggregateId: INV_A, expectedRevision: 5 }),
    );
  });

  it("AUI-1018, AUI-1019 & AUI-3094 : contrôle le rôle lecteur et les transitions mission exactes", async () => {
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        GetAgent: okQuery({ agent_id: AGENT_1, project_id: PROJECT_A, revision: 2 }),
        ListInvocations: okQuery({
          items: [{ invocation_id: INV_A, agent_id: AGENT_1, state: "running", revision: 5 }],
        }),
        DiscoverTerminals: okQuery({ items: [] }),
      },
    });

    const renderWithMission = (state: string | undefined, readOnly = false) =>
      render(
        <RuntimeContext.Provider value={readOnly ? READ_ONLY_RUNTIME : OPERATOR_RUNTIME}>
          <HierarchyInspector
            transport={transport}
            agent={makeHierarchyAgent()}
            parent={null}
            event={null}
            recentEvents={[]}
            mission={{
              id: MISSION_A,
              projectId: PROJECT_A,
              title: "Mission M",
              ...(state !== undefined ? { state } : {}),
              revision: 2,
              leaderAgentId: AGENT_1,
              ownerAgentId: null,
            }}
            attempt={0}
            demo={false}
            rolePolicyReader={null}
            command={command}
            freshAgents
            feedback={null}
            onClose={() => {}}
            onRefresh={() => {}}
            onOpenActivity={undefined}
            onOpenTerminal={undefined}
            onOpenRun={undefined}
            onOpenDecision={undefined}
            onSelectEvent={() => {}}
          />
        </RuntimeContext.Provider>,
      );

    // AUI-1018: viewer has controls disabled
    const v1 = renderWithMission("active", true);
    expect(await screen.findByRole("button", { name: "Interrompre" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Mettre la mission en pause" })).toBeDisabled();
    expect(screen.getByText(/Session en lecture seule/i)).toBeVisible();
    v1.unmount();

    // AUI-3094: blocked -> Resume only, never Pause
    const v2 = renderWithMission("blocked");
    expect(screen.getByRole("button", { name: "Reprendre la mission" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Mettre la mission en pause" })).toBeNull();
    v2.unmount();

    // AUI-3094: succeeded (terminal) -> neither Pause nor Resume
    const v3 = renderWithMission("succeeded");
    expect(screen.queryByRole("button", { name: "Mettre la mission en pause" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reprendre la mission" })).toBeNull();
    expect(screen.getByText(/Mission terminée/i)).toBeVisible();
    v3.unmount();

    // AUI-1019: unknown state -> neither Pause nor Resume
    const v4 = renderWithMission("unknown");
    expect(screen.queryByRole("button", { name: "Mettre la mission en pause" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reprendre la mission" })).toBeNull();
    expect(screen.getByText(/État de la mission non confirmé/i)).toBeVisible();
    v4.unmount();
  });

  it("AUI-1021 & AUI-1022 : affiche l’erreur des terminaux avec réessai et pagine exécutions/terminaux", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    let failTerminals = true;
    const transport = new FixtureTransport({
      queries: {
        GetAgent: okQuery({ agent_id: AGENT_1, project_id: PROJECT_A, revision: 2 }),
        ListInvocations: ({ payload }) =>
          payload.opaque_cursor === "inv-p2"
            ? okQuery({
                items: [
                  { invocation_id: INV_B, agent_id: AGENT_1, state: "completed", revision: 2 },
                ],
              })
            : okQuery({
                items: [{ invocation_id: INV_A, agent_id: AGENT_1, state: "running", revision: 1 }],
                next_cursor: "inv-p2",
              }),
        DiscoverTerminals: ({ payload }) => {
          if (failTerminals) throw new Error("Terminals down");
          return payload.opaque_cursor === "term-p2"
            ? okQuery({
                items: [
                  {
                    terminal_id: "term-51",
                    mission_id: MISSION_A,
                    owner_agent_id: AGENT_1,
                    purpose_key: "Terminal 51",
                    state: "ready",
                  },
                ],
              })
            : okQuery({
                items: [
                  {
                    terminal_id: "term-1",
                    mission_id: MISSION_A,
                    owner_agent_id: AGENT_1,
                    purpose_key: "Terminal 1",
                    state: "ready",
                  },
                ],
                next_cursor: "term-p2",
              });
        },
      },
    });

    const view = render(
      <HierarchyInspector
        transport={transport}
        agent={makeHierarchyAgent()}
        parent={null}
        event={null}
        recentEvents={[]}
        mission={null}
        attempt={0}
        demo={false}
        rolePolicyReader={null}
        command={command}
        freshAgents
        feedback={null}
        onClose={() => {}}
        onRefresh={() => {}}
        onOpenActivity={undefined}
        onOpenTerminal={undefined}
        onOpenRun={undefined}
        onOpenDecision={undefined}
        onSelectEvent={() => {}}
      />,
    );
    // AUI-1021: error is clearly displayed inside Terminaux liés
    const termRegion = await screen.findByRole("region", { name: "Terminaux liés" });
    expect(within(termRegion).getByText("Terminaux liés indisponibles.")).toBeVisible();

    // AUI-1022: load 2nd page of invocations
    await user.click(await screen.findByRole("button", { name: "Charger plus d’exécutions" }));
    expect(await screen.findByText(/Terminé/i)).toBeVisible();

    // Recover terminals and load page 2
    failTerminals = false;
    view.rerender(
      <HierarchyInspector
        transport={transport}
        agent={makeHierarchyAgent()}
        parent={null}
        event={null}
        recentEvents={[]}
        mission={null}
        attempt={1}
        demo={false}
        rolePolicyReader={null}
        command={command}
        freshAgents
        feedback={null}
        onClose={() => {}}
        onRefresh={() => {}}
        onOpenActivity={undefined}
        onOpenTerminal={undefined}
        onOpenRun={undefined}
        onOpenDecision={undefined}
        onSelectEvent={() => {}}
      />,
    );
    expect(await screen.findByText("Terminal 1")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Charger plus de terminaux" }));
    expect(await screen.findByText("Terminal 51")).toBeVisible();
  });
});

describe("M309 Shard 06 — HierarchyPanel (AUI-1023..1027, AUI-3095, AUI-3096)", () => {
  it("AUI-1023 : masque les boutons de création en mode lecteur sur graphe vide", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(
      <RuntimeContext.Provider value={READ_ONLY_RUNTIME}>
        <HierarchyPanel
          transport={transport}
          projectId={PROJECT_A}
          enabled
          attempt={0}
          onRefresh={() => {}}
          onCreateAgent={() => {}}
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText("Aucun agent enregistré dans ce projet.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Ajouter un agent/i })).toBeNull();
  });

  it("AUI-1024, AUI-1025 & AUI-3095 : garde Agents précédents en erreur, cherche page 2 et qualifie Développer cette page", async () => {
    const user = userEvent.setup();
    let failPage2 = false;
    const page1Agents = Array.from({ length: 4 }, (_, i) => ({
      agent_id: uuid(2000 + i),
      name: `Agent P1-${String(i)}`,
      level: "N",
      project_id: PROJECT_A,
      state: "active",
      revision: 1,
    }));
    const page2Agent = {
      agent_id: uuid(2999),
      name: "Agent Page Deux Unique",
      level: "N",
      project_id: PROJECT_A,
      state: "active",
      revision: 1,
    };
    const transport = new FixtureTransport({
      queries: {
        ListAgents: ({ payload }) => {
          if (payload.opaque_cursor === "p2") {
            if (failPage2) throw new Error("Page 2 failed");
            return okQuery({ items: [page2Agent] });
          }
          return okQuery({ items: page1Agents, next_cursor: "p2" });
        },
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
        GetAgent: ({ payload }) =>
          okQuery({ agent_id: payload.agent_id, project_id: PROJECT_A, revision: 1 }),
        DiscoverTerminals: okQuery({ items: [] }),
      },
    });

    render(
      <HierarchyPanel
        transport={transport}
        projectId={PROJECT_A}
        enabled
        attempt={0}
        onRefresh={() => {}}
      />,
    );
    // AUI-3095: paginated footer says Développer cette page & qualifies scope
    expect(await screen.findByRole("button", { name: "Développer cette page" })).toBeVisible();
    expect(screen.getByText(/de cette page \(d’autres pages disponibles\)/)).toBeVisible();

    // AUI-1025: search across pages finds page 2 agent
    await user.click(screen.getByRole("button", { name: "Rechercher sur tout le projet" }));
    await user.click(screen.getByRole("button", { name: /Afficher les choix/ }));
    expect(await screen.findByRole("option", { name: /Agent Page Deux Unique/ })).toBeVisible();
    await user.keyboard("{Escape}");

    // AUI-1024: page 2 error keeps Agents précédents enabled
    failPage2 = true;
    await user.click(screen.getByRole("button", { name: "Agents suivants" }));
    expect(await screen.findByText("Impossible de charger les agents.")).toBeVisible();
    const prevBtn = screen.getByRole("button", { name: "Agents précédents" });
    expect(prevBtn).toBeEnabled();
    await user.click(prevBtn);
    expect(await screen.findByRole("button", { name: "Inspecter Agent P1-0 — N" })).toBeVisible();
  });

  it("AUI-1026, AUI-1027 & AUI-3096 : pagine les ancêtres, synchronise lien/événement en URL et borne la concurrence GetRoleVersion", async () => {
    const user = userEvent.setup();
    let inFlight = 0;
    let peakInFlight = 0;
    const agents = Array.from({ length: 10 }, (_, i) => ({
      agent_id: uuid(3000 + i),
      name: `Worker ${String(i)}`,
      level: "N",
      project_id: PROJECT_A,
      organization_parent_id: i === 0 ? uuid(3999) : null,
      role_version_id: uuid(4000 + i),
      state: "active",
      revision: 1,
    }));
    const transport = new FixtureTransport({
      queries: {
        ListAgents: ({ project_id, payload }) => {
          if (project_id === null) {
            return payload.opaque_cursor === "anc-p2"
              ? okQuery({
                  items: [
                    {
                      agent_id: uuid(3999),
                      name: "Parent Page 2",
                      level: "N+1",
                      project_id: PROJECT_B,
                      state: "active",
                      revision: 1,
                    },
                  ],
                })
              : okQuery({ items: [], next_cursor: "anc-p2" });
          }
          return okQuery({ items: agents });
        },
        GetRoleVersion: async ({ payload }) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          return okQuery({
            version_id: payload.registry_version_id,
            entry_kind: "role",
            status: "published",
            scope_kind: "project",
            namespace: PROJECT_A,
            role_id: "dev",
            version: 1,
            model_policy: { policy_ref: { id: "std", version: 1 } },
          });
        },
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
        GetAgent: ({ payload }) =>
          okQuery({ agent_id: payload.agent_id, project_id: PROJECT_A, revision: 1 }),
        DiscoverTerminals: okQuery({ items: [] }),
      },
    });

    render(
      <HierarchyPanel
        transport={transport}
        projectId={PROJECT_A}
        enabled
        attempt={0}
        onRefresh={() => {}}
      />,
    );
    // AUI-1026: parent from global page 2 resolved
    expect(
      await screen.findByRole("button", { name: "Inspecter Parent Page 2 — N+1" }),
    ).toBeVisible();

    // AUI-1027: clicking link syncs hierarchyLink in URL & popstate closes inspector
    await user.click(screen.getByRole("button", { name: /Lien de Parent Page 2 à Worker 0/ }));
    expect(new URLSearchParams(window.location.search).get("hierarchyLink")).toBe(
      `${uuid(3999)}:${uuid(3000)}`,
    );
    act(() => {
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.queryByTestId("hierarchy-inspector")).toBeNull();

    // AUI-3096: expand all 10 cards with distinct role versions -> peak concurrency capped at <= 4
    await user.click(screen.getByRole("button", { name: "Voir tous les agents" }));
    await screen.findByRole("button", { name: "Inspecter Worker 9 — N" });
    await vi.waitFor(() => {
      expect(transport.queries("GetRoleVersion").length).toBe(10);
    });
    expect(peakInFlight).toBeLessThanOrEqual(4);
  });
});

describe("M309 Shard 06 — AgentsSpace (AUI-0908 P1, AUI-3079 P1, AUI-0904..0907, AUI-3077, AUI-3078)", () => {
  it("AUI-0908 (P1) & AUI-0907 : sépare les commandes de mission avec cible explicite et vérifie l’état de mission", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?agentTab=commands");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [{ project_id: PROJECT_A, name: "Projet A", state: "active", revision: 1 }],
        }),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_A,
              project_id: PROJECT_A,
              title: "Mission Active A",
              state: "active",
              revision: 3,
            },
            {
              mission_id: MISSION_B,
              project_id: PROJECT_A,
              title: "Mission Terminée B",
              state: "succeeded",
              revision: 4,
            },
          ],
        }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({
          items: [{ invocation_id: INV_A, agent_id: AGENT_1, state: "running", revision: 2 }],
        }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
        GetContextManifest: okQuery({ manifest_id: "" }),
      },
      commands: {
        PauseMission: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id),
      },
    });
    render(<AgentsSpace transport={transport} daemonReady />);

    const missionSection = await screen.findByRole("region", { name: "Commandes de mission" });
    expect(
      await within(missionSection).findByTestId("agents-mission-command-target"),
    ).toHaveTextContent("Mission Active A");
    expect(within(missionSection).getByRole("button", { name: "Pause mission" })).toBeEnabled();
    expect(within(missionSection).getByRole("button", { name: "Reprise mission" })).toBeDisabled();

    // Switch target to Mission B (succeeded) -> both Pause & Resume disabled
    await user.click(within(missionSection).getByRole("button", { name: /Afficher les choix/ }));
    await user.click(await screen.findByRole("option", { name: /Mission Terminée B/ }));
    expect(within(missionSection).getByRole("button", { name: "Pause mission" })).toBeDisabled();
    expect(within(missionSection).getByRole("button", { name: "Reprise mission" })).toBeDisabled();
    expect(
      within(missionSection).getByText(
        /Mission terminée \(Réussie\) : pause et reprise indisponibles/i,
      ),
    ).toBeVisible();
  });

  it("AUI-3079 (P1) : ne substitue pas silencieusement une autre exécution quand la cible URL est introuvable", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", `/?agentTab=commands&invocation=${INV_A}`);
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [{ project_id: PROJECT_A, name: "Projet A", state: "active", revision: 1 }],
        }),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_A,
              project_id: PROJECT_A,
              title: "M1",
              state: "active",
              revision: 1,
            },
          ],
        }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({
          items: [{ invocation_id: INV_B, agent_id: AGENT_1, state: "running", revision: 7 }],
        }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(<AgentsSpace transport={transport} daemonReady />);

    const alert = await screen.findByTestId("missing-invocation-alert");
    expect(alert).toHaveTextContent(INV_A);
    expect(screen.getByRole("button", { name: "Interrompre invocation" })).toBeDisabled();

    // Clearing missing target allows choosing INV_B explicitly
    await user.click(screen.getByRole("button", { name: "Effacer la cible introuvable" }));
    expect(screen.queryByTestId("missing-invocation-alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Interrompre invocation" })).toBeEnabled();
  });

  it("AUI-0905, AUI-0906, AUI-3077 & AUI-3078 : distingue échec missions, protège lecteur, mémorise both et isole directoryAgent", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [{ project_id: PROJECT_A, name: "Projet A", state: "active", revision: 1 }],
        }),
        ListMissions: () => {
          throw new Error("Missions down");
        },
        ListAgents: okQuery({
          items: [
            {
              agent_id: AGENT_1,
              name: "Dir Agent",
              level: "N",
              project_id: PROJECT_A,
              state: "active",
              revision: 1,
            },
          ],
        }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });

    // AUI-0906: viewer gets no create buttons anywhere
    const viewerView = render(
      <RuntimeContext.Provider value={READ_ONLY_RUNTIME}>
        <AgentsSpace transport={transport} daemonReady />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: "Ajouter un agent" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Ajouter un agent ·/i })).toBeNull();
    viewerView.unmount();

    // AUI-0905 + AUI-3077 + AUI-3078
    const view = render(<AgentsSpace transport={transport} daemonReady />);
    await user.click(screen.getByRole("button", { name: "Ajouter un agent" }));
    expect(await screen.findByText("Impossible de charger les missions du projet.")).toBeVisible();
    expect(screen.queryByText(/Préparez une mission/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Exécutions et commandes d’agent" }));
    await user.click(
      screen.getByRole("button", { name: "Liste et détails techniques des agents" }),
    );
    expect(new URLSearchParams(window.location.search).get("agentTab")).toBe("both");

    await user.click(await screen.findByTestId(`agent-row-${AGENT_1}`));
    expect(new URLSearchParams(window.location.search).get("directoryAgent")).toBe(AGENT_1);
    expect(new URLSearchParams(window.location.search).get("agent")).toBeNull();
    view.unmount();

    // Remount restores BOTH panels
    window.history.replaceState(null, "", "/?agentTab=both");
    render(<AgentsSpace transport={transport} daemonReady />);
    expect(await screen.findByRole("region", { name: "Commandes de mission" })).toBeVisible();
    expect(await screen.findByRole("tree")).toBeVisible();
  });
});

describe("M309 Shard 06 — AgentCreationForm (AUI-1028 P1, AUI-1029, AUI-1030, AUI-1031, AUI-3097)", () => {
  it("AUI-1028 (P1) & AUI-1029 : retrouve une tâche antérieure hors des 50 dernières et garde des libellés métier stables", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    const fiftyMissionBTasks = Array.from({ length: 50 }, (_, i) => ({
      task_id: uuid(6000 + i),
      mission_id: MISSION_B,
      title: `contrat-b-${String(i)} (scope-b)`,
      state: "ready",
    }));
    const transport = new FixtureTransport({
      queries: {
        GetOverview: okQuery({
          tasks: [
            {
              task_id: uuid(5500),
              mission_id: MISSION_A,
              title: "audit-securite (scope-alpha)",
              state: "ready",
              revision: 2,
            },
            ...fiftyMissionBTasks,
          ],
        }),
        SearchEvents: ({ payload }) => {
          if (payload.query === MISSION_A && !payload.opaque_cursor) {
            return okQuery({ items: [], next_cursor: "tasks-p2" });
          }
          if (payload.query === MISSION_A && payload.opaque_cursor === "tasks-p2") {
            return okQuery({
              items: [
                makeEnvelope({
                  event_id: uuid(7100),
                  event_type: "TaskAssigned",
                  aggregate_id: TASK_OLD_A,
                  aggregate_revision: 4,
                  payload: {
                    task_id: TASK_OLD_A,
                    mission_id: MISSION_A,
                    contract_version_id: "analyse-ancienne",
                    scope_id: "scope-beta",
                    state: "ready",
                  },
                }),
              ],
            });
          }
          return okQuery({ items: [] });
        },
      },
    });
    render(
      <AgentCreationForm
        transport={transport}
        projectId={PROJECT_A}
        mission={{
          id: MISSION_A,
          projectId: PROJECT_A,
          title: "Mission A",
          state: "active",
          revision: 1,
          ownerRef: "user",
          ownerEpoch: 0,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={command}
        attempt={0}
      />,
    );

    // Load page 2 of older tasks for Mission A
    await user.click(
      await screen.findByRole("button", { name: "Charger plus de tâches pour cette mission" }),
    );
    await user.click(screen.getByRole("button", { name: /Afficher les choix/ }));
    // AUI-1029: stable business contract + scope labels (not Tâche 1 / Tâche 2)
    expect(await screen.findByRole("option", { name: /audit-securite/ })).toBeVisible();
    const olderOption = await screen.findByRole("option", { name: /analyse-ancienne/ });
    expect(olderOption).toBeVisible();
    await user.click(olderOption);
    expect(screen.getByRole("button", { name: "Créer agent" })).toBeEnabled();
  });

  it("AUI-1030, AUI-1031 & AUI-3097 : gère chargement, réessai révision et effacement sans rétablissement", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    let failRev = true;
    const transport = new FixtureTransport({
      queries: {
        GetOverview: okQuery({
          tasks: [
            {
              task_id: TASK_OLD_A,
              mission_id: MISSION_A,
              title: "revue-code (repo-main)",
              state: "ready",
            },
          ],
        }),
        SearchEvents: ({ payload }) => {
          if (payload.aggregate_id === TASK_OLD_A) {
            if (failRev) throw new Error("SearchEvents failed");
            return okQuery({
              items: [makeEnvelope({ aggregate_id: TASK_OLD_A, aggregate_revision: 6 })],
            });
          }
          return okQuery({ items: [] });
        },
      },
    });

    render(
      <AgentCreationForm
        transport={transport}
        projectId={PROJECT_A}
        mission={{
          id: MISSION_A,
          projectId: PROJECT_A,
          title: "Mission A",
          state: "active",
          revision: 1,
          ownerRef: "user",
          ownerEpoch: 0,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={command}
        attempt={0}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Afficher les choix/ }));
    await user.click(await screen.findByRole("option", { name: /revue-code/ }));

    // AUI-1030: shows retryable revision error, then recovers automatically without manual revision field
    expect(
      await screen.findByText(/Impossible de lire automatiquement la révision/i),
    ).toBeVisible();
    failRev = false;
    await user.click(screen.getByRole("button", { name: "Réessayer la lecture de la révision" }));
    expect(await screen.findByTestId("agent-task-resolved-revision")).toHaveTextContent("6");
    expect(screen.queryByLabelText("Révision de tâche *")).not.toBeInTheDocument();

    // AUI-3097: clearing the optional technical revision input keeps it empty (no snap-back)
    await user.click(screen.getByText("Détails techniques de la tâche"));
    const techTaskInput = screen.getByLabelText("Tâche associée (identifiant technique)");
    await user.clear(techTaskInput);
    await user.type(techTaskInput, TASK_OLD_A);
    const techRevInput = screen.getByLabelText("Révision technique (optionnel)");
    await user.clear(techRevInput);
    expect(techRevInput).toHaveValue(null);
    await user.type(techRevInput, "9");
    expect(techRevInput).toHaveValue(9);
  });
});

describe("M309 Shard 06 — AgentDelegationForm (AUI-1035 P1, AUI-1032..1034, AUI-1036, AUI-3098)", () => {
  it("AUI-1035 (P1), AUI-1032, AUI-1033, AUI-1036 & AUI-3098 : refuse un stratège d’autre projet, distingue les périmètres, pagine et bloque mission terminée", async () => {
    const user = userEvent.setup();
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        ListAgents: ({ payload }) =>
          payload.opaque_cursor === "ag-p2"
            ? okQuery({
                items: [
                  {
                    agent_id: AGENT_3,
                    name: "Agent Page 2",
                    level: "N+2",
                    project_id: PROJECT_A,
                    state: "active",
                    revision: 1,
                  },
                ],
              })
            : okQuery({
                items: [
                  {
                    agent_id: AGENT_1,
                    name: "Parent Orphelin",
                    level: "N+1",
                    project_id: PROJECT_A,
                    organization_parent_id: uuid(9999),
                    state: "active",
                    revision: 1,
                  },
                  {
                    agent_id: AGENT_2,
                    name: "Stratège Autre Projet",
                    level: "N+2",
                    project_id: PROJECT_B,
                    state: "active",
                    revision: 1,
                  },
                ],
                next_cursor: "ag-p2",
              }),
        SearchRoles: ({ payload }) =>
          payload.opaque_cursor === "role-p2"
            ? okQuery({
                items: [{ version_id: ROLE_2, id: "role-page-2", version: 2, status: "published" }],
              })
            : okQuery({
                items: [{ version_id: ROLE_1, id: "role-page-1", version: 1, status: "published" }],
                next_cursor: "role-p2",
              }),
        SearchEvents: okQuery({
          items: [
            makeEnvelope({
              event_id: uuid(801),
              payload: {
                scope_ref: "scope:repo-api",
                scope_label: "API Backend",
                scope_revision: 1,
              },
            }),
            makeEnvelope({
              event_id: uuid(802),
              payload: {
                scope_ref: "scope:repo-ui",
                scope_label: "Interface Web",
                scope_revision: 2,
              },
            }),
          ],
        }),
      },
    });

    render(
      <AgentDelegationForm
        transport={transport}
        projectId={PROJECT_A}
        mission={{
          id: MISSION_A,
          projectId: PROJECT_A,
          title: "Mission Terminée",
          state: "succeeded",
          revision: 2,
          ownerRef: "user",
          ownerEpoch: 0,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={command}
        attempt={0}
        initialLevel="N"
      />,
    );

    // AUI-1032: future tense before submission
    expect(screen.getByText(/sera enregistrée lors de la validation/)).toBeVisible();
    expect(screen.queryByText(/est enregistrée\./)).toBeNull();

    // AUI-3098: terminal mission rejected in missingFields
    expect(
      screen.getByText(/une mission non terminée \(la mission sélectionnée est/),
    ).toBeVisible();

    // AUI-1035: picking orphan parent must NOT auto-select Stratège Autre Projet
    const parentCombo = screen.getByRole("combobox", { name: "Agent de rattachement" });
    await user.click(parentCombo);
    const openBtns = screen.getAllByRole("button", { name: /Afficher les choix/ });
    const [parentBtn, , roleBtn, scopeBtn] = openBtns;
    if (!parentBtn || !roleBtn || !scopeBtn) throw new Error("Boutons SmartField attendus");
    await user.click(parentBtn);
    await user.click(await screen.findByRole("option", { name: /Parent Orphelin/ }));
    const ownerCombo = screen.getByRole("combobox", { name: "Responsable de mission" });
    expect(ownerCombo).toHaveValue("");

    // AUI-1033: two scopes have distinct labels
    await user.click(scopeBtn);
    expect(await screen.findByRole("option", { name: /API Backend/ })).toBeVisible();
    expect(screen.getByRole("option", { name: /Interface Web/ })).toBeVisible();
    await user.keyboard("{Escape}");

    // AUI-1036: load page 2 of roles & agents
    await user.click(screen.getByRole("button", { name: "Charger plus de rôles" }));
    await user.click(roleBtn);
    expect(await screen.findByRole("option", { name: /role-page-2/ })).toBeVisible();
  });

  it("AUI-1034 : distingue l’échec du catalogue de rôles d’un catalogue vide", async () => {
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        ListAgents: okQuery({ items: [] }),
        SearchRoles: () => {
          throw new Error("Role catalog down");
        },
        SearchEvents: okQuery({ items: [] }),
      },
    });
    render(
      <AgentDelegationForm
        transport={transport}
        projectId={PROJECT_A}
        mission={null}
        command={command}
        attempt={0}
        initialLevel="N+2"
      />,
    );
    expect(
      await screen.findByText("Impossible de charger le catalogue des rôles publiés."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Réessayer le chargement" })).toBeVisible();
  });
});

describe("M309 Shard 06 — TimelinePanel (AUI-1076 P1, AUI-1077..1081, AUI-1191)", () => {
  it("AUI-1076 (P1), AUI-1080 & AUI-1081 : sélection manuelle dépasse la cible initiale, libellés FR et URL inspectée", async () => {
    const user = userEvent.setup();
    const evA = makeEnvelope({ event_id: uuid(910), sequence: 10, event_type: "RunCreated" });
    const evB = makeEnvelope({ event_id: uuid(911), sequence: 11, event_type: "MissionPaused" });
    const transport = new FixtureTransport({
      queries: {
        GetActivitySnapshot: okQuery({ sequence: 11, recent_events: [evB, evA] }),
        SearchEvents: okQuery({ items: [evB, evA] }),
      },
      stream: { cursor: { stream_id: STREAM_ID, sequence: 11 } },
    });

    // Parent keeps selectedEventId stuck on evA (simulating unconsumed navigationTarget)
    render(
      <TimelinePanel
        transport={transport}
        projectId={PROJECT_A}
        selectedEventId={evA.event_id}
        onSelectEvent={() => {}}
      />,
    );

    const rowA = await screen.findByTestId("event-row-10");
    const rowB = screen.getByTestId("event-row-11");
    expect(rowA).toHaveAttribute("aria-pressed", "true");
    // AUI-1080: French event caption & sequence badge (not raw RunCreated / seq)
    expect(rowA).toHaveTextContent("Exécution préparée");
    expect(rowB).toHaveTextContent("Mission mise en pause");
    expect(screen.getByText(/Curseur : séquence 11/)).toBeVisible();

    // AUI-1076: clicking row B overrides initial A for aria-pressed AND Inspecter
    await user.click(rowB);
    expect(rowB).toHaveAttribute("aria-pressed", "true");
    expect(rowA).toHaveAttribute("aria-pressed", "false");

    await user.click(screen.getByTestId("structured-detail-open-event"));
    expect(screen.getByRole("dialog")).toHaveTextContent("Mission mise en pause");
    // AUI-1081: URL sync + popstate close
    expect(new URLSearchParams(window.location.search).get("timelineEvent")).toBe(evB.event_id);
    act(() => {
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("AUI-1077, AUI-1078 & AUI-1079 : temporise le filtre, signale le mode dégradé récent et distingue les nouveautés en direct", async () => {
    const ev1 = makeEnvelope({ event_id: uuid(920), sequence: 1, event_type: "RunCreated" });
    const ev2 = makeEnvelope({ event_id: uuid(921), sequence: 2, event_type: "RunStarted" });
    const ev3 = makeEnvelope({ event_id: uuid(922), sequence: 3, event_type: "RunCompleted" });
    let failSearch = true;
    const transport = new FixtureTransport({
      queries: {
        GetActivitySnapshot: okQuery({ sequence: 2, recent_events: [ev2, ev1] }),
        SearchEvents: () => {
          if (failSearch) throw new Error("Search unavailable");
          return okQuery({ items: [ev2, ev1] });
        },
      },
      stream: { cursor: { stream_id: STREAM_ID, sequence: 2 } },
    });

    const view = render(
      <TimelinePanel
        transport={transport}
        projectId={PROJECT_A}
        pageSize={2}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );
    // AUI-1078: SearchEvents failure while snapshot is ready shows degraded warning
    expect(await screen.findByTestId("timeline-degraded-recent")).toBeVisible();

    // Recover SearchEvents and push live arrival on full page of 2 (AUI-1079)
    failSearch = false;
    view.rerender(
      <TimelinePanel
        transport={transport}
        projectId={PROJECT_A}
        pageSize={2}
        selectedEventId={null}
        onSelectEvent={() => {}}
        refreshSignal={1}
      />,
    );
    await vi.waitFor(() => {
      expect(screen.queryByTestId("timeline-degraded-recent")).toBeNull();
    });
    act(() => {
      transport.pushNotification({
        kind: "events",
        events: [ev3],
        cursor: { stream_id: STREAM_ID, sequence: 3 },
      });
    });
    expect(screen.getByTestId("timeline-cache-counter")).toHaveTextContent(
      "Page : 2 / 2 max · +1 nouveauté en direct",
    );

    // AUI-1077: rapid typing does not immediately fire SearchEvents per keystroke
    const beforeCount = transport.queries("SearchEvents").length;
    const input = screen.getByTestId("timeline-filter-input");
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "ab" } });
    fireEvent.change(input, { target: { value: "abc" } });
    expect(transport.queries("SearchEvents").length).toBe(beforeCount);
    await vi.waitFor(() => {
      expect(transport.queries("SearchEvents").length).toBe(beforeCount + 1);
    });
    expect(transport.queries("SearchEvents").at(-1)?.request.payload.query).toBe("abc");
  });

  it("AUI-1191 : affiche l’état vide explicite en mode démonstration quand le filtre ne correspond à rien", async () => {
    const user = userEvent.setup();
    render(
      <TimelinePanel
        demoMode
        totalEvents={20}
        pageSize={10}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );
    await user.type(screen.getByTestId("timeline-filter-input"), "terme-inexistant-zzz");
    const empty = await screen.findByTestId("timeline-empty");
    expect(empty).toHaveTextContent(
      "Aucun événement ne correspond au filtre « terme-inexistant-zzz ».",
    );
    await user.click(within(empty).getByRole("button", { name: "Effacer le filtre" }));
    expect(screen.queryByTestId("timeline-empty")).toBeNull();
  });
});
