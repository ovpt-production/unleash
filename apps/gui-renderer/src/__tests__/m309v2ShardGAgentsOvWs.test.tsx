// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentGovernanceActions } from "../components/AgentGovernanceActions";
import { AgentReassignmentForm } from "../components/AgentReassignmentForm";
import { AgentTreePanel } from "../components/AgentTreePanel";
import { formatAgentRoleLabel, formatCardBlockedReason } from "../components/HierarchyDiagram";
import { HierarchyInspector } from "../components/HierarchyInspector";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { BudgetAllocationChart } from "../components/charts/BudgetAllocationChart";
import {
  CapacityGaugeChart,
  formatCapacityTooltipEntry,
} from "../components/charts/CapacityGaugeChart";
import { OverviewActivityChart } from "../components/charts/OverviewActivityChart";
import type { HierarchyAgent } from "../components/hierarchyData";
import { buildAgentTree } from "../data/m0Fixtures";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  AgentNode,
  CommandReceipt,
  EventEnvelope,
  GuiQueryInput,
  QueryResponse,
  TimelineEventItem,
} from "../ipc/types";
import { AgentCreationForm } from "../spaces/AgentCreationForm";
import { AgentsSpace } from "../spaces/AgentsSpace";
import { MissionDependencies } from "../spaces/MissionDependencies";
import { MissionExchanges } from "../spaces/MissionExchanges";
import { MissionsSpace } from "../spaces/MissionsSpace";
import { OverviewProjectControls } from "../spaces/OverviewProjectControls";
import { OverviewSystemDetails } from "../spaces/OverviewSignals";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { WorkspaceAddForm } from "../spaces/WorkspaceAddForm";
import { WorkspaceIntegration, isValidGitObjectIdHex } from "../spaces/WorkspaceIntegration";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import { useProjectDirectory, useSpaceCommand } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJ_A = uuid(101);
const MISSION_A = uuid(201);
const MISSION_B = uuid(202);
const MISSION_DEL = uuid(299);
const GOAL_1 = uuid(301);
const GOAL_MISSING = uuid(399);
const AGENT_1 = uuid(401);
const INV_RUN = uuid(501);
const INV_DONE = uuid(502);
const INV_FAIL = uuid(503);
const INV_CANCEL = uuid(504);
const CONV_1 = uuid(601);
const CONV_2 = uuid(602);
const CONV_MISSING = uuid(699);
const RUN_1 = uuid(701);
const RUN_2 = uuid(702);
const RUN_MANUAL = uuid(703);
const WT_A = uuid(801);
const WT_B = uuid(802);
const STREAM_ID = uuid(900);
const OID_SHA1_A = "a".repeat(40);
const OID_SHA1_B = "b".repeat(40);
const OID_SHA256 = "c".repeat(64);
const DATE = "2026-12-27T10:00:00Z";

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

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: {
      auth_mode: "oidc",
      authenticated: true,
      actor_label: "alice@ovpt.fr",
      display_name: "Alice Martin",
      read_only: false,
      csrf_token: "csrf-test",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: true, remote_oauth: false },
    },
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

function makeReadOnlyRuntime(): RuntimeContextValue {
  const base = makeRuntime();
  return {
    ...base,
    remoteSession: {
      auth_mode: "oidc",
      authenticated: true,
      actor_label: "viewer@ovpt.fr",
      display_name: "Lecteur",
      read_only: true,
      csrf_token: null,
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: true, remote_oauth: false },
    },
  };
}

function makeAgentNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: AGENT_1,
    name: "Agent Alpha",
    level: "N",
    role: "implementer",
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
    projectId: PROJ_A,
    revision: 3,
    roleVersionId: null,
    governance: null,
    globalGovernance: null,
    ...overrides,
  };
}

function makeEnvelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    event_id: uuid(750),
    stream_id: STREAM_ID,
    sequence: 1,
    event_type: "ActionDispatched",
    schema_version: 1,
    occurred_at: DATE,
    recorded_at: DATE,
    project_id: PROJ_A,
    aggregate_id: PROJ_A,
    aggregate_revision: 1,
    actor_ref: "operator",
    correlation_id: PROJ_A,
    command_id: PROJ_A,
    causation: { kind: "command", id: PROJ_A },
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
    summary: `#${String(envelope.sequence)} ${envelope.event_type}`,
    ...overrides,
  };
}

function makeMockCommand(): ReturnType<typeof useSpaceCommand> & {
  submitSpy: ReturnType<typeof vi.fn>;
} {
  const submitSpy = vi.fn().mockResolvedValue(true);
  return {
    state: { kind: "idle" },
    submit: submitSpy,
    submitReceipt: vi.fn().mockResolvedValue(null),
    retryPreserved: vi.fn().mockResolvedValue(undefined),
    inspectReceipt: vi.fn().mockResolvedValue(undefined),
    submitSpy,
  };
}

function ProjectControlsHarness({
  transport,
  attempt = 0,
}: {
  transport: FixtureTransport;
  attempt?: number;
}) {
  const projectsDir = useProjectDirectory(transport, null, attempt, true);
  return (
    <OverviewProjectControls
      transport={transport}
      projectsDir={projectsDir}
      effectiveAttempt={attempt}
      isLoaded
      focusRequest={null}
      refresh={() => {}}
      onMutation={undefined}
    />
  );
}

function ExchangesHarness({ transport }: { transport: FixtureTransport }) {
  const command = useSpaceCommand(transport, () => {});
  return (
    <MissionExchanges
      transport={transport}
      projectId={PROJ_A}
      mission={{
        id: MISSION_A,
        projectId: PROJ_A,
        title: "Mission Alpha",
        state: "active",
        revision: 1,
        ownerRef: "user",
        ownerEpoch: 1,
        leaderAgentId: null,
        ownerAgentId: null,
      }}
      daemonReady
      missionLoading={false}
      command={command}
      attempt={0}
      refresh={() => {}}
    />
  );
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("M309 v2 Shard G — Agents, Missions, Vue d’ensemble, Workspaces & Graphiques", () => {
  it("AUI-4507 (P1) : une mission demandée absente des pages chargées n’est pas remplacée par une autre cible", async () => {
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
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
      commands: {
        PauseMission: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id),
      },
    });

    const view = render(<AgentsSpace transport={transport} daemonReady />);
    const missionSection = await screen.findByRole("region", { name: "Commandes de mission" });
    const alert = await within(missionSection).findByTestId("missing-mission-alert");
    expect(alert).toHaveTextContent(MISSION_B);
    // Ne jamais substituer MISSION_A comme cible des commandes
    expect(within(missionSection).queryByTestId("agents-mission-command-target")).toBeNull();
    expect(within(missionSection).getByRole("button", { name: "Pause mission" })).toBeDisabled();
    expect(within(missionSection).getByRole("button", { name: "Reprise mission" })).toBeDisabled();

    // Charger page 2 résout MISSION_B et autorise Pause sur MISSION_B
    await user.click(within(alert).getByRole("button", { name: "Charger les missions suivantes" }));
    expect(
      await within(missionSection).findByTestId("agents-mission-command-target"),
    ).toHaveTextContent("Mission B (page 2)");
    await user.click(within(missionSection).getByRole("button", { name: "Pause mission" }));
    expect(transport.commands("PauseMission")[0]?.request).toMatchObject({
      aggregate_id: MISSION_B,
      expected_revision: 4,
    });
    view.unmount();

    // Cas mission supprimée (sans next_cursor) : effacement explicite disponible
    window.history.replaceState(null, "", `/?agentTab=commands&mission=${MISSION_DEL}`);
    const deletedTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        ListMissions: okQuery({ items: [], next_cursor: null }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(<AgentsSpace transport={deletedTransport} daemonReady />);
    const deletedAlert = await screen.findByTestId("missing-mission-alert");
    expect(deletedAlert).toHaveTextContent(MISSION_DEL);
    await user.click(within(deletedAlert).getByRole("button", { name: "Effacer la sélection" }));
    expect(screen.queryByTestId("missing-mission-alert")).toBeNull();
  });

  it("AUI-3469 (P1) : la confirmation de retrait fige la cible et revalide identité, révision et état retired", async () => {
    const user = userEvent.setup();
    let wtAState = "active";
    let wtARevision = 3;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            repositories: [
              { repo_id: "repo-1", root_path: "/repos/atlas", default_branch: "main" },
            ],
          },
        ]),
        ListWorkspaces: okQuery({
          items: [
            {
              workspace_id: "ws-wt-a",
              repo_id: "repo-1",
              worktree_id: WT_A,
              root_path: "/repos/wt-a",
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
              path: "/repos/wt-a",
              worktree_id: WT_A,
              branch_ref: "refs/heads/feat-a",
              head_oid: { format: "sha1", hex: OID_SHA1_A },
              dirty: "dirty",
              ownership: "managed",
            },
          ],
        }),
        GetWorktree: () =>
          okQuery({
            worktree_id: WT_A,
            repo_id: "repo-1",
            canonical_path: "/repos/wt-a",
            branch_ref: "refs/heads/feat-a",
            head_oid: { format: "sha1", hex: OID_SHA1_A },
            dirty: true,
            revision: wtARevision,
            state: wtAState,
          }),
        GetWorkspaceDiff: okQuery({}),
        ListRuns: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
        ReadPolicySummary: okQuery({}),
      },
      commands: {
        RetireWorktree: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id),
      },
    });

    render(<WorkspacesSpace transport={transport} daemonReady />);
    await user.click(await screen.findByText("Retirer la copie gérée", { selector: "summary" }));
    const retireBtn = screen.getByRole("button", { name: "Retirer cette copie" });
    await waitFor(() => {
      expect(retireBtn).toBeEnabled();
    });
    await user.click(retireBtn);
    const dialog = await screen.findByTestId("worktree-retire-confirm-dialog");
    expect(dialog).toHaveTextContent("/repos/wt-a");

    // Actualisation externe passant la copie en retired avant confirmation
    wtAState = "retired";
    wtARevision = 4;
    fireEvent.click(screen.getByRole("button", { name: "Actualiser les espaces", hidden: true }));
    await waitFor(() => {
      expect(transport.queries("GetWorktree").length).toBeGreaterThanOrEqual(2);
    });
    await user.click(within(dialog).getByRole("button", { name: "Confirmer le retrait" }));
    expect(transport.commands("RetireWorktree")).toHaveLength(0);
    expect(await screen.findByTestId("worktree-retire-guard-notice")).toHaveTextContent(
      /changé pendant la confirmation/i,
    );
  });

  it("AUI-4550 : interdit Interrompre sur une exécution déjà terminée dans HierarchyInspector et AgentsSpace", async () => {
    const command = makeMockCommand();
    const transport = new FixtureTransport({
      queries: {
        GetAgent: okQuery({ agent_id: AGENT_1, project_id: PROJ_A, revision: 2 }),
        ListInvocations: okQuery({
          items: [
            { invocation_id: INV_RUN, agent_id: AGENT_1, state: "running", revision: 5 },
            { invocation_id: INV_DONE, agent_id: AGENT_1, state: "completed", revision: 6 },
            { invocation_id: INV_FAIL, agent_id: AGENT_1, state: "failed", revision: 7 },
            { invocation_id: INV_CANCEL, agent_id: AGENT_1, state: "cancelled", revision: 8 },
          ],
        }),
        DiscoverTerminals: okQuery({ items: [] }),
      },
    });

    const insp = render(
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
    // Un seul bouton Interrompre (pour INV_RUN), et mention indisponible pour les 3 états finaux
    const interruptButtons = await screen.findAllByRole("button", { name: "Interrompre" });
    expect(interruptButtons).toHaveLength(1);
    expect(screen.getAllByText(/Interruption indisponible/i)).toHaveLength(3);
    insp.unmount();

    // AgentsSpace : exécution terminée sélectionnée -> bouton Interrompre invocation désactivé
    window.history.replaceState(null, "", `/?agentTab=commands&invocation=${INV_DONE}`);
    const spaceTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        ListMissions: okQuery({ items: [] }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({
          items: [{ invocation_id: INV_DONE, agent_id: AGENT_1, state: "completed", revision: 6 }],
        }),
        GetContextManifest: okQuery({ manifest_id: "" }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(<AgentsSpace transport={spaceTransport} daemonReady />);
    expect(await screen.findByText(/Exécution déjà terminée/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Interrompre invocation" })).toBeDisabled();
  });

  it("AUI-3115, AUI-4506, AUI-4636, AUI-4637 & AUI-4763 : focus initial, surbrillance d’événement, effectifs par niveau et rôle effectif", async () => {
    const user = userEvent.setup();
    const css = readFileSync("src/components/HierarchyPanel.css", "utf8");
    // AUI-4506 & AUI-4763 : styles CSS distincts pour surbrillance et retrait intérieur d’en-tête
    expect(css).toContain('.hierarchy-node[data-highlighted="true"][aria-pressed="false"]');
    expect(css).toContain(".hierarchy-tier-count");

    const manyWorkers: AgentNode[] = Array.from({ length: 5 }, (_, idx) =>
      makeAgentNode({
        id: uuid(420 + idx),
        name: `Worker ${String(idx + 1)}`,
        level: "N",
        role: idx === 0 ? "verifier" : "implementer",
      }),
    );

    const transport = new FixtureTransport({
      queries: {
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(
      <HierarchyPanel
        transport={transport}
        projectId={PROJ_A}
        enabled
        attempt={0}
        demoAgents={manyWorkers}
        selectedAgentId={manyWorkers[0]?.id ?? null}
        onRefresh={() => {}}
      />,
    );

    // AUI-3115 : le bouton « Fermer le détail » ne prend PAS le focus à l’ouverture initiale
    const closeBtn = await screen.findByRole("button", { name: "Fermer le détail" });
    expect(closeBtn).not.toHaveFocus();

    // AUI-4636 : en-tête de colonne N indique « 3 / 5 » (visibles / chargés)
    expect(screen.getByTestId("hierarchy-tier-count-N")).toHaveTextContent("3 / 5");

    // AUI-4637 : inspecteur distingue « Niveau hiérarchique » et « Rôle » effectif
    const inspector = screen.getByTestId("hierarchy-inspector");
    expect(inspector).toHaveTextContent("Niveau hiérarchique");
    expect(inspector).toHaveTextContent("N · Exécution");
    expect(inspector).toHaveTextContent("Vérificateur");

    // Clic explicite sur une carte déplace bien le focus sur « Fermer le détail »
    await user.click(screen.getByRole("button", { name: "Inspecter Worker 2 — N" }));
    expect(screen.getByRole("button", { name: "Fermer le détail" })).toHaveFocus();
  });

  it("AUI-3119, AUI-4638, AUI-3124, AUI-3125 & AUI-3126 : libellés français, pile mobile sans traits superposés et activité récente accessible", async () => {
    const css = readFileSync("src/components/HierarchyPanel.css", "utf8");
    // AUI-3125, AUI-3126 & AUI-4638 : hauteur tactile >= 24px, grille 2 colonnes et masquage des traits empilés
    expect(css).toContain("min-block-size: 28px");
    expect(css).toContain("white-space: nowrap");
    expect(css).toMatch(
      /@media\s*\(max-width:\s*700px\)[\s\S]*\.hierarchy-connections\s*\{\s*display:\s*none;/,
    );

    // AUI-3119 : traduction des rôles standard et conservation des rôles libres + nettoyage du code de blocage
    expect(formatAgentRoleLabel("director")).toBe("Directeur de domaine");
    expect(formatAgentRoleLabel("team-leader")).toBe("Chef d’équipe");
    expect(formatAgentRoleLabel("implementer")).toBe("Exécutant technique");
    expect(formatAgentRoleLabel("verifier")).toBe("Vérificateur");
    expect(formatAgentRoleLabel("Architecte métier")).toBe("Architecte métier");
    expect(
      formatCardBlockedReason(
        "Intégration bloquée : cible checkout active (blocked_target_checkout)",
      ),
    ).toBe("Intégration bloquée : cible checkout active");

    // AUI-3124 & AUI-3126 : 5 événements distincts avec noms accessibles uniques et colonne d’action alignée
    const demoEvents: TimelineEventItem[] = [
      makeTimelineItem({
        envelope: makeEnvelope({
          event_id: uuid(761),
          sequence: 1,
          event_type: "ActionDispatched",
        }),
      }),
      makeTimelineItem({
        envelope: makeEnvelope({
          event_id: uuid(762),
          sequence: 2,
          event_type: "ObservationRecorded",
        }),
      }),
      makeTimelineItem({
        envelope: makeEnvelope({
          event_id: uuid(763),
          sequence: 3,
          event_type: "CheckpointReached",
        }),
      }),
      makeTimelineItem({
        envelope: makeEnvelope({
          event_id: uuid(764),
          sequence: 4,
          event_type: "CustomUnknownEvent",
        }),
      }),
      makeTimelineItem({
        envelope: makeEnvelope({
          event_id: uuid(765),
          sequence: 5,
          event_type: "CustomUnknownEvent",
        }),
      }),
    ];
    const transport = new FixtureTransport({
      queries: {
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({
          sequence: 5,
          recent_events: demoEvents.map((e) => e.envelope),
        }),
      },
    });
    render(
      <HierarchyPanel
        transport={transport}
        projectId={PROJ_A}
        enabled
        attempt={0}
        onRefresh={() => {}}
        onOpenRelated={vi.fn()}
      />,
    );
    const openBtns = await screen.findAllByRole("button", { name: /^Ouvrir l’élément/ });
    expect(openBtns).toHaveLength(5);
    const labels = new Set(openBtns.map((btn) => btn.getAttribute("aria-label")));
    expect(labels.size).toBe(5);
  });

  it("AUI-4676, AUI-4728, AUI-4504 & AUI-4505 : gravité textuelle, résumé mobile insécable, révocation fraîche et pagination générationnelle", async () => {
    const user = userEvent.setup();
    const css = readFileSync("src/components/HierarchyPanel.css", "utf8");
    expect(css).toContain(".hierarchy-summary-group");

    // AUI-4676 & AUI-4728 : badges textuels Danger/Attention et couples insécables dans le résumé
    const transport = new FixtureTransport({
      queries: {
        ListAgents: okQuery({
          items: [
            {
              agent_id: AGENT_1,
              name: "Agent Strat",
              level: "N+2",
              project_id: PROJ_A,
              state: "active",
              revision: 1,
            },
          ],
        }),
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({
          sequence: 2,
          recent_events: [
            makeEnvelope({
              event_id: uuid(771),
              sequence: 1,
              event_type: "RunFailed",
              payload: { reason: "Erreur fatale" },
            }),
            makeEnvelope({
              event_id: uuid(772),
              sequence: 2,
              event_type: "RunPaused",
              payload: { reason: "En attente" },
            }),
          ],
        }),
      },
    });
    const panelView = render(
      <HierarchyPanel
        transport={transport}
        projectId={PROJ_A}
        enabled
        attempt={0}
        compactOrganization
        onRefresh={() => {}}
      />,
    );
    expect(await screen.findByText("Danger")).toBeVisible();
    expect(screen.getByText("Attention")).toBeVisible();
    const orgSummary = screen.getByTestId("overview-organization").querySelector("summary");
    expect(orgSummary).not.toBeNull();
    expect(orgSummary?.classList.contains("hierarchy-summary-group")).toBe(true);
    expect(orgSummary?.textContent).toBe("1 agent chargé · N+2 : 1 · N+1 : 0 · N : 0");
    panelView.unmount();

    // AUI-4504 : confirmation de révocation désactivée quand !fresh et fermée sur changement de révision
    const command = makeMockCommand();
    const govView = render(
      <AgentGovernanceActions
        agentId={AGENT_1}
        agentName="Agent Alpha"
        governance={{
          status: "active",
          scopeKind: "project",
          scopeId: PROJ_A,
          revision: 2,
          reason: null,
          guardPropagationState: "local_only",
        }}
        globalGovernance={null}
        command={command}
        fresh
      />,
    );
    await user.type(screen.getByLabelText("Motif de la modification d’accès"), "Incident");
    await user.click(screen.getByRole("button", { name: "Révoquer l’accès de cet agent" }));
    const confirmBtn = within(screen.getByTestId("agent-revoke-confirm")).getByRole("button", {
      name: "Confirmer la révocation de cet agent",
    });
    expect(confirmBtn).toBeEnabled();
    govView.rerender(
      <AgentGovernanceActions
        agentId={AGENT_1}
        agentName="Agent Alpha"
        governance={{
          status: "active",
          scopeKind: "project",
          scopeId: PROJ_A,
          revision: 2,
          reason: null,
          guardPropagationState: "local_only",
        }}
        globalGovernance={null}
        command={command}
        fresh={false}
      />,
    );
    expect(confirmBtn).toBeDisabled();
    govView.unmount();

    // AUI-4505 : une réponse tardive de pagination (attempt 0) n’écrase pas la tentative 1
    const stalePageDeferred: { resolve: ((value: QueryResponse) => void) | null } = {
      resolve: null,
    };
    let callCount = 0;
    const reassignTransport = new FixtureTransport({
      queries: {
        ListMissions: ({ payload }) => {
          callCount += 1;
          if (payload.opaque_cursor === "stale_p2") {
            return new Promise<QueryResponse>((resolve) => {
              stalePageDeferred.resolve = resolve;
            });
          }
          if (payload.opaque_cursor === "fresh_p2") {
            return okQuery({
              items: [
                {
                  mission_id: MISSION_B,
                  project_id: PROJ_A,
                  title: "Mission Fraîche P2",
                  state: "active",
                  revision: 2,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                mission_id: MISSION_A,
                project_id: PROJ_A,
                title: "Mission Page 1",
                state: "active",
                revision: 1,
              },
            ],
            next_cursor: callCount === 1 ? "stale_p2" : "fresh_p2",
          });
        },
      },
    });
    const reassignView = render(
      <AgentReassignmentForm
        transport={reassignTransport}
        projectId={PROJ_A}
        agentId={AGENT_1}
        revision={3}
        attempt={0}
        disabled={false}
        command={command}
        refresh={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Préparer une réaffectation" }));
    await user.click(await screen.findByRole("button", { name: "Charger les missions suivantes" }));
    reassignView.rerender(
      <AgentReassignmentForm
        transport={reassignTransport}
        projectId={PROJ_A}
        agentId={AGENT_1}
        revision={3}
        attempt={1}
        disabled={false}
        command={command}
        refresh={() => {}}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Charger les missions suivantes" }));
    // Résoudre la vieille requête stale_p2 APRÈS la nouvelle fresh_p2
    await act(async () => {
      stalePageDeferred.resolve?.(
        okQuery({
          items: [
            {
              mission_id: MISSION_DEL,
              project_id: PROJ_A,
              title: "Mission Périmée",
              state: "active",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
      );
      await Promise.resolve();
    });
    await user.click(screen.getByRole("button", { name: /Afficher les choix/ }));
    expect(await screen.findByRole("option", { name: /Mission Fraîche P2/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Mission Périmée/ })).toBeNull();
  });

  it("AUI-4259, AUI-4551 & AUI-4552 : conservation des brouillons entre modes, erreur partielle de tâches et rejet des missions terminées", async () => {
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
        ListAgents: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        SearchEvents: () => Promise.reject(new Error("SearchEvents indisponible")),
        GetOverview: okQuery({ pending_tasks: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    const spaceView = render(<AgentsSpace transport={transport} daemonReady />);
    await user.click(await screen.findByRole("button", { name: "Ajouter un agent" }));
    // Basculer vers Déléguer un mandat, saisir un résultat attendu, basculer vers Depuis une tâche puis revenir
    await user.click(screen.getByRole("button", { name: "Déléguer un mandat" }));
    const objectiveField = await screen.findByLabelText("Résultat attendu");
    await user.type(objectiveField, "Objectif conservé au retour");
    await user.click(screen.getByRole("button", { name: "Depuis une tâche" }));
    // AUI-4551 : erreur partielle (SearchEvents en échec malgré GetOverview réussi) visible avec réessai
    expect(await screen.findByTestId("agent-tasks-source-error")).toBeVisible();
    // Retour vers Déléguer un mandat : brouillon intact (AUI-4259)
    await user.click(screen.getByRole("button", { name: "Déléguer un mandat" }));
    expect(await screen.findByLabelText("Résultat attendu")).toHaveValue(
      "Objectif conservé au retour",
    );
    spaceView.unmount();

    // AUI-4552 : mission terminée interdit la création depuis une tâche
    const command = makeMockCommand();
    const taskTransport = new FixtureTransport({
      queries: {
        GetOverview: okQuery({
          pending_tasks: [
            {
              task_id: uuid(551),
              mission_id: MISSION_B,
              title: "Tâche terminée",
              state: "ready",
              revision: 2,
            },
          ],
        }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });
    render(
      <AgentCreationForm
        transport={taskTransport}
        projectId={PROJ_A}
        mission={{
          id: MISSION_B,
          projectId: PROJ_A,
          title: "Mission Terminée",
          state: "succeeded",
          revision: 3,
          ownerRef: "user",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={command}
        attempt={0}
      />,
    );
    expect(await screen.findByText(/La mission sélectionnée est terminée/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Créer agent" })).toBeDisabled();
  });

  it("AUI-3129, AUI-4248, AUI-4635 & AUI-4735 : compteurs complets, lecture seule, hauteur adaptative et badges neutres dans AgentTreePanel", () => {
    // AUI-3129 : sur 1 000 agents synthétiques, la somme des compteurs couvre exactement 1 000
    const thousand = buildAgentTree(1000);
    const fullView = render(
      <AgentTreePanel
        agents={thousand}
        pool={{
          activeSlots: 0,
          configuredLimit: 5,
          hardMaxLimit: 50,
          controlReserve: 1,
          queuedCount: 0,
        }}
        selectedAgentId={null}
        onSelectAgent={() => {}}
      />,
    );
    const badges = screen.getByTestId("agent-tree-summary-badges");
    expect(badges).toHaveTextContent(/En erreur : 122/);
    expect(badges).toHaveTextContent(/En attente : 244/);
    fullView.unmount();

    // AUI-4635 & AUI-4735 : un seul agent dormant -> hauteur auto (pas 300px vide) et badges neutres pour 0 blocage / 0 actif
    const single = [makeAgentNode({ logicalState: "dormant" })];
    const singleView = render(
      <AgentTreePanel
        agents={single}
        pool={{
          activeSlots: 0,
          configuredLimit: 5,
          hardMaxLimit: 50,
          controlReserve: 1,
          queuedCount: 0,
        }}
        selectedAgentId={null}
        onSelectAgent={() => {}}
      />,
    );
    expect(screen.getByTestId("agent-tree-scroll").style.height).toBe("auto");
    expect(screen.getByText("Bloqués : 0").className).toBe("badge");
    expect(screen.getByText(/Pool global : 0\/5/).className).toBe("badge");
    singleView.unmount();

    // AUI-4248 : en lecture seule avec liste vide, ne conseille pas de créer un agent
    render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <AgentTreePanel agents={[]} pool={null} selectedAgentId={null} onSelectAgent={() => {}} />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByTestId("agents-empty-state")).not.toHaveTextContent(/Créez un agent/i);
    expect(screen.getByTestId("agents-empty-state")).toHaveTextContent(/lecture seule/i);
  });

  it("AUI-4484, AUI-4675, AUI-4799, AUI-4245 & AUI-4800 : décisions lecteur, erreur alertes visible, guidance vide, gravités et organisation compacte", async () => {
    const user = userEvent.setup();
    let failAlerts = true;
    let emptyMissions = false;
    const onNavigateSpace = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas" }]),
        ListMissions: () =>
          okQuery({
            items: emptyMissions
              ? []
              : [
                  {
                    mission_id: MISSION_A,
                    project_id: PROJ_A,
                    title: "Mission Atlas",
                    state: "active",
                    revision: 2,
                  },
                ],
            next_cursor: null,
          }),
        ListDecisions: okQuery({
          items: [{ decision_id: "d1", title: "Décision initiale", status: "recorded" }],
          next_cursor: null,
        }),
        ListAlerts: () => {
          if (failAlerts) return Promise.reject(new Error("Alertes indisponibles"));
          return okQuery({
            items: [
              {
                alert_id: "a1",
                message: "Alerte bloquante",
                severity: "blocking",
                state: "active",
                blocking: true,
              },
              { alert_id: "a2", message: "Alerte erreur", severity: "error", state: "active" },
              { alert_id: "a3", message: "Alerte attention", severity: "warning", state: "active" },
              { alert_id: "a4", message: "Alerte info", severity: "info", state: "active" },
            ],
            next_cursor: null,
          });
        },
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });

    // AUI-4484 & AUI-4675 : lecteur ne voit pas le formulaire de décision éditable ; erreur alertes visible hors <details>
    const roView = render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <MissionsSpace transport={transport} onNavigateSpace={onNavigateSpace} />
      </RuntimeContext.Provider>,
    );
    await user.click(await screen.findByRole("button", { name: "Examiner une décision" }));
    expect(await screen.findByText("Décision initiale")).toBeVisible();
    expect(screen.getByTestId("mission-decisions-readonly-notice")).toBeVisible();
    expect(screen.queryByLabelText("Motif de la décision")).toBeNull();
    // Erreur d’alertes visible directement dans la section Alertes (pas cachée dans <details> fermé)
    const alertsSection = screen.getByRole("region", { name: "Alertes du projet" });
    expect(within(alertsSection).getByRole("alert")).toBeVisible();
    roView.unmount();

    // AUI-4245, AUI-4799 & AUI-4800 : 4 niveaux d’alertes distincts + guidance vide + organisation compacte repliée
    failAlerts = false;
    emptyMissions = true;
    render(<MissionsSpace transport={transport} onNavigateSpace={onNavigateSpace} />);
    expect(await screen.findByTestId("missions-empty-guidance")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Préparer dans Agents" }));
    expect(onNavigateSpace).toHaveBeenCalledWith("agents");
    // AUI-4800 : les explications N+2/N+1/N sont rangées dans un dépliant replié
    expect(screen.getByText("Comprendre les niveaux N+2, N+1 et N")).toBeVisible();
    // AUI-4245 : badges distincts bloquant (danger) vs information (neutre)
    expect(screen.getByText("Bloquant").className).toContain("badge-danger");
    expect(screen.getByText("Information").className).toBe("badge");
  });

  it("AUI-4553, AUI-4554, AUI-4555, AUI-4556 & AUI-4557 : dépendances bornées/rejouables, reset msgCursor, erreur fil directe et repères auteurs stables", async () => {
    const user = userEvent.setup();
    // AUI-4553 & AUI-4554 : concurrence bornée <= 4 et relance possible après échec GetMission
    let inFlight = 0;
    let peakInFlight = 0;
    let failFirstPeer = true;
    const peerIds = Array.from({ length: 8 }, (_, idx) => uuid(250 + idx));
    const center = {
      id: MISSION_A,
      projectId: PROJ_A,
      title: "Mission Centre",
      state: "active",
      revision: 1,
      ownerRef: "user",
      ownerEpoch: 1,
      leaderAgentId: null,
      ownerAgentId: null,
    };
    const depTransport = new FixtureTransport({
      queries: {
        ListDependencies: (req: GuiQueryInput) =>
          req.payload.producer_mission_id === MISSION_A
            ? okQuery({
                items: peerIds.map((pid, idx) => ({
                  dependency_id: `dep-${String(idx)}`,
                  producer_mission_id: MISSION_A,
                  consumer_mission_id: pid,
                  state: "pending",
                })),
                next_cursor: null,
              })
            : okQuery({ items: [], next_cursor: null }),
        GetMission: async (req: GuiQueryInput) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight -= 1;
          if (req.payload.mission_id === peerIds[0] && failFirstPeer) {
            throw new Error("Timeout transitoire");
          }
          return okQuery({
            mission_id: req.payload.mission_id,
            title: `Partenaire ${String(req.payload.mission_id).slice(-3)}`,
            state: "active",
          });
        },
      },
    });
    const depView = render(
      <MissionDependencies
        transport={depTransport}
        mission={center}
        missions={[center]}
        attempt={0}
        refresh={() => {}}
        onSelectMission={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Dépendances de la mission"));
    expect(await screen.findByTestId("dependency-peers-error")).toBeVisible();
    expect(peakInFlight).toBeLessThanOrEqual(4);
    failFirstPeer = false;
    await user.click(screen.getByRole("button", { name: "Relancer la lecture des noms" }));
    expect(await screen.findByText("Partenaire 250")).toBeVisible();
    depView.unmount();

    // AUI-4555, AUI-4556 & AUI-4557 : reset msgCursor, erreur GetConversation directe et auteurs UUID stables
    window.history.replaceState(null, "", `/?conversation=${CONV_MISSING}`);
    const authorA = "aaaa0001-0000-4000-8000-000000000911";
    const authorB = "bbbb0002-0000-4000-8000-000000000922";
    let failDirectConv = true;
    const convTransport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_1,
              title: "Fil Un",
              project_id: PROJ_A,
              mission_id: MISSION_A,
              state: "open",
              revision: 1,
            },
            {
              conversation_id: CONV_2,
              title: "Fil Deux",
              project_id: PROJ_A,
              mission_id: MISSION_A,
              state: "open",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: (req: GuiQueryInput) => {
          if (req.payload.conversation_id === CONV_MISSING) {
            if (failDirectConv) return Promise.reject(new Error("IPC temporaire"));
            return okQuery({
              conversation: {
                conversation_id: CONV_MISSING,
                title: "Fil Retrouvé",
                project_id: PROJ_A,
                mission_id: MISSION_A,
                state: "open",
                revision: 1,
              },
              messages: [],
              next_cursor: null,
            });
          }
          if (req.payload.conversation_id === CONV_1) {
            return req.payload.opaque_cursor === "p2"
              ? okQuery({
                  messages: [{ message_id: "m2", author: authorB, body: "Page 2 auteur B" }],
                  next_cursor: null,
                })
              : okQuery({
                  messages: [
                    { message_id: "m1a", author: authorA, body: "Page 1 auteur A" },
                    { message_id: "m1b", author: authorB, body: "Page 1 auteur B" },
                  ],
                  next_cursor: "p2",
                });
          }
          return okQuery({
            messages: [{ message_id: "m3", author: authorA, body: "Fil 2 page 1" }],
            next_cursor: null,
          });
        },
      },
    });
    render(<ExchangesHarness transport={convTransport} />);
    // AUI-4556 : erreur directe distinguée avec réessai
    expect(await screen.findByTestId("direct-conversation-error")).toBeVisible();
    failDirectConv = false;
    await user.click(screen.getByRole("button", { name: "Réessayer la lecture" }));
    expect(await screen.findByRole("combobox", { name: "Conversation" })).toHaveValue(
      "Fil Retrouvé",
    );

    // Passer sur Fil Un, paginer vers p2 (AUI-4557), puis changer vers Fil Deux (AUI-4555)
    await user.click(screen.getByRole("button", { name: /Afficher les choix pour Conversation/ }));
    await user.click(await screen.findByRole("option", { name: /Fil Un/ }));
    expect(await screen.findByText("Page 1 auteur B")).toBeVisible();
    const authorBLabelPage1 = `Participant ${authorB.slice(0, 8)}`;
    expect(screen.getByText(authorBLabelPage1)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("Page 2 auteur B")).toBeVisible();
    expect(screen.getByText(authorBLabelPage1)).toBeVisible();

    // Changer de fil vers Fil Deux : msgCursor ne doit pas être transmis à Fil Deux
    await user.click(screen.getByRole("button", { name: /Afficher les choix pour Conversation/ }));
    await user.click(await screen.findByRole("option", { name: /Fil Deux/ }));
    expect(await screen.findByText("Fil 2 page 1")).toBeVisible();
    const fil2Calls = convTransport
      .queries("GetConversation")
      .filter((c) => c.request.payload.conversation_id === CONV_2);
    expect(fil2Calls.every((c) => c.request.payload.opaque_cursor === undefined)).toBe(true);
  });

  it("AUI-4485, AUI-4486, AUI-4695 & AUI-3845 : conservation des brouillons, erreur GetGoal distinguée et cohérence objectif dans OverviewProjectControls", async () => {
    const user = userEvent.setup();
    let goalsList: unknown[] = [];
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Atlas", description: "Desc", weight: 2, revision: 1 },
        ]),
        ListGoals: () => okQuery({ items: goalsList, next_cursor: null }),
        GetGoal: () => Promise.reject(new Error("Timeout réseau")),
      },
    });

    // AUI-4695 : sans objectif, bouton limité à « Modifier le projet »
    const noGoalView = render(<ProjectControlsHarness transport={transport} />);
    const editProjectBtn = await screen.findByRole("button", { name: "Modifier le projet" });
    await user.click(editProjectBtn);
    // AUI-4485 : fermer puis rouvrir conserve les champs en cours
    const nameInput = screen.getByLabelText("Nom mis à jour du projet");
    await user.clear(nameInput);
    await user.type(nameInput, "Atlas Brouillon");
    await user.click(screen.getByRole("button", { name: "Fermer la modification" }));
    await user.click(screen.getByRole("button", { name: "Modifier le projet" }));
    expect(screen.getByLabelText("Nom mis à jour du projet")).toHaveValue("Atlas Brouillon");
    // Abandon explicite réinitialise les champs
    await user.click(screen.getByRole("button", { name: "Abandonner les modifications" }));
    expect(screen.getByLabelText("Nom mis à jour du projet")).toHaveValue("Atlas");
    noGoalView.unmount();

    // AUI-3845 & AUI-4486 : avec objectif, libellé constant « objectif » ; échec GetGoal distinct d’absent
    goalsList = [
      {
        goal_id: GOAL_1,
        project_id: PROJ_A,
        title: "Livrer V1",
        completion_policy: "human",
        state: "active",
        definition_ref: "goal:v1",
        revision: 1,
      },
    ];
    render(
      <NavigationTargetContext.Provider
        value={{ kind: "goal", id: GOAL_MISSING, projectId: PROJ_A, nonce: 1 }}
      >
        <ProjectControlsHarness transport={transport} />
      </NavigationTargetContext.Provider>,
    );
    expect(await screen.findByTestId("direct-goal-read-error")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Sélectionner un objectif disponible" }));
    const editBothBtn = await screen.findByRole("button", {
      name: "Modifier le projet ou l’objectif",
    });
    await user.click(editBothBtn);
    expect(screen.getByText("Référence technique de l’objectif")).toBeVisible();
  });

  it("AUI-4625, AUI-4629, AUI-4696, AUI-4816 & AUI-4818 : diagnostic statut, périmètres explicites, Diff Git conditionné, cible Journal et déconnexion", async () => {
    const user = userEvent.setup();
    // AUI-4625 : distingue réponse illisible sans mode d’une coupure de liaison
    const sysView = render(
      <OverviewSystemDetails
        daemon={{ state: "error", message: "Mode du service absent de la réponse" }}
        overview={null}
        refresh={() => {}}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplète ou illisible/i);
    sysView.unmount();

    // AUI-4818 : déconnecté -> cliquer « Reconnecter avant de charger » ne lance pas GetOverview
    const disconnectedTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        GetOverview: okQuery({
          projects_count: 1,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
      },
    });
    const onRefresh = vi.fn();
    const disconnView = render(
      <OverviewSpace
        transport={disconnectedTransport}
        daemonStatus={{ state: "error", message: "Déconnecté" }}
        autoLoad={false}
        onNavigateSpace={vi.fn()}
        onRefresh={onRefresh}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Reconnecter avant de charger" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(disconnectedTransport.queries("GetOverview")).toHaveLength(0);
    disconnView.unmount();

    // AUI-4629, AUI-4696 & AUI-4816 : périmètre explicite, pas de « Diff Git » sans dépôt, « Voir le journal » cible event
    const onOpenTarget = vi.fn();
    const connectedTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", repositories: [] }]),
        GetOverview: okQuery({
          projects_count: 2,
          active_goals_count: 1,
          active_missions_count: 3,
          active_runs_count: 1,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: "p1",
              profile_version: 1,
              profile_version_ref: "p1@v1",
              model: "claude-haiku-5-5",
              provider_kind: "anthropic",
              qualification: "qualified",
            },
          ],
          next_after_profile_id: null,
        }),
        GetDaemonStatus: okQuery({ mode: "ready", resync_state: "synced" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
      },
    });
    render(
      <OverviewSpace
        transport={connectedTransport}
        onNavigateSpace={vi.fn()}
        onOpenTarget={onOpenTarget}
      />,
    );
    const chart = await screen.findByTestId("overview-activity-chart");
    expect(chart).toHaveTextContent("Activité · tous les projets");
    expect(screen.getByTestId("overview-models-scope")).toHaveTextContent(/Utilisateur et projet/i);
    // AUI-4696 : sans dépôt Git, propose « Choisir un espace Git » plutôt que « Diff Git »
    expect(screen.queryByRole("button", { name: "Diff Git" })).toBeNull();
    expect(screen.getByText("Choisir un espace Git")).toBeVisible();
    // AUI-4816 : « Voir le journal » émet une cible kind="event" + ?activitySection=journal
    await user.click(screen.getByRole("button", { name: "Voir le journal" }));
    expect(onOpenTarget).toHaveBeenCalledWith(expect.objectContaining({ kind: "event" }));
    expect(new URLSearchParams(window.location.search).get("activitySection")).toBe("journal");
  });

  it("AUI-3188, AUI-4817, AUI-3179, AUI-3180 & AUI-4829 : guide démarrage, graduations non tronquées, 4 catégories mobile et singulier modèle", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", repositories: [] }]),
        GetOverview: okQuery({
          projects_count: 1,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({ mode: "ready", resync_state: "synced" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ sequence: 0, recent_events: [] }),
        ListRuns: okQuery({ items: [] }),
        ListConversations: okQuery({ items: [] }),
      },
    });
    const ovView = render(<OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />);
    const quickstart = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    // AUI-3188 : projet déjà disponible -> Consulter le projet actif + Créer un autre projet
    expect(
      within(quickstart).getByRole("button", { name: "Consulter le projet actif" }),
    ).toBeVisible();
    expect(within(quickstart).getByRole("button", { name: "Créer un autre projet" })).toBeVisible();
    // AUI-4817 : modèle à configurer -> bouton étape 1 en primary, Poser une question en secondaire
    expect(
      within(quickstart).getByRole("button", { name: "Configurer un modèle IA" }).className,
    ).toContain("control-button-primary");
    expect(
      within(quickstart).getByRole("button", { name: "Poser une question" }).className,
    ).not.toContain("control-button-primary");
    ovView.unmount();

    // AUI-3179, AUI-3180 & AUI-4829 : pas de marge gauche négative, 4 catégories visibles, singulier 0/1 modèle prêt
    const origMatchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      const list = origMatchMedia(query);
      Object.defineProperty(list, "matches", {
        configurable: true,
        value: query.includes("prefers-reduced-motion"),
      });
      return list;
    });
    render(
      <OverviewActivityChart
        data={[
          { label: "Projets", count: 44, tone: "primary" },
          { label: "Objectifs", count: 12, tone: "indigo" },
          { label: "Missions", count: 15, tone: "success" },
          { label: "Exécutions", count: 120, tone: "amber" },
        ]}
        qualifiedModels={0}
        totalModels={1}
        modelsStatus="ready"
      />,
    );
    expect(screen.getByText("0/1 modèle prêt")).toBeVisible();
    const chartEl = screen.getByTestId("overview-activity-chart");
    const svgTexts = Array.from(chartEl.querySelectorAll("text"));
    const tickTexts = svgTexts.map((node) => node.textContent);
    expect(tickTexts).toContain("Projets");
    expect(tickTexts).toContain("Objectifs");
    expect(tickTexts).toContain("Missions");
    expect(tickTexts).toContain("Exécutions");
    const tickXPositions = svgTexts
      .map((node) => Number(node.getAttribute("x") ?? "0"))
      .filter((value) => Number.isFinite(value));
    expect(tickXPositions.every((x) => x >= 0)).toBe(true);
  });

  it("AUI-4258, AUI-4828 & AUI-4898 : infobulle bi-échelle et pastille CapacityGaugeChart, couleurs de vigilance BudgetAllocationChart", () => {
    // AUI-4258 : infobulle distingue les deux échelles et expose le taux de la limite configurée
    expect(formatCapacityTooltipEntry(10, "Exécutions actives", 5, 5, 50, 100)).toEqual([
      "10 % du plafond (50) · 100 % de la limite configurée (5/5)",
      "Exécutions actives",
    ]);
    expect(formatCapacityTooltipEntry(10, "Limite configurée", 0, 5, 50, 0)).toEqual([
      "10 % du plafond (50) (5/50)",
      "Limite configurée",
    ]);

    // AUI-4828 : pastille de capacité précise « Limite configurée · 10% du plafond »
    const capView = render(
      <CapacityGaugeChart activeSlots={0} configuredLimit={5} hardMaxLimit={50} />,
    );
    expect(screen.getByTestId("capacity-configured-pill")).toHaveTextContent(
      "Limite configurée · 10% du plafond",
    );
    capView.unmount();

    // AUI-4898 : Alerte (70 %) utilise attention (jamais success) et Critique (90 %) utilise danger
    const origMatchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      const list = origMatchMedia(query);
      Object.defineProperty(list, "matches", {
        configurable: true,
        value: query.includes("prefers-reduced-motion"),
      });
      return list;
    });
    render(<BudgetAllocationChart previewLimitUsd={10} modelPolicyCount={1} />);
    const budgetChart = screen.getByTestId("budget-allocation-chart");
    const fills = Array.from(budgetChart.querySelectorAll("[fill]")).map((el) =>
      el.getAttribute("fill"),
    );
    expect(fills).not.toContain("var(--color-success)");
    expect(fills).toContain("var(--color-attention)");
    expect(fills).toContain("var(--color-danger)");
  });

  it("AUI-3465, AUI-3466, AUI-3467, AUI-3468 & AUI-3526 : URL worktree préservée, copie absente signalée et carte persistante honnête", async () => {
    // AUI-3465 : ?worktree=/repos/wt-a préservé dès le montage
    window.history.replaceState(null, "", "/?worktree=%2Frepos%2Fwt-a");
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            repositories: [
              { repo_id: "repo-1", root_path: "/repos/atlas", default_branch: "main" },
            ],
          },
        ]),
        ListWorkspaces: okQuery({ items: [], next_cursor: null }),
        ListWorktrees: okQuery({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [
            {
              path: "/repos/wt-a",
              worktree_id: WT_A,
              branch_ref: "refs/heads/feat-a",
              head_oid: { format: "sha1", hex: OID_SHA1_A },
              dirty: "clean",
              ownership: "managed",
            },
          ],
        }),
        GetWorktree: okQuery({
          worktree_id: WT_A,
          repo_id: "repo-1",
          canonical_path: "/repos/wt-a",
          revision: 1,
          state: "active",
        }),
        GetWorkspaceDiff: okQuery({}),
        ListRuns: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
        ReadPolicySummary: okQuery({}),
      },
    });
    const okView = render(<WorkspacesSpace transport={transport} daemonReady />);
    await screen.findByRole("combobox", { name: "Copie de travail" });
    expect(new URLSearchParams(window.location.search).get("worktree")).toBe("/repos/wt-a");
    okView.unmount();

    // AUI-3466, AUI-3467 & AUI-3468 : copie absente signalée + occupation inconnue (pas 0) + montage non confirmé
    window.history.replaceState(null, "", "/?worktree=%2Frepos%2Fintrouvable");
    const k8sUnknownRuntime = makeRuntime({
      remoteSession: {
        auth_mode: "persistent_confined_ui",
        authenticated: true,
        actor_label: "alice@ovpt.fr",
        display_name: "Alice",
        read_only: false,
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: false,
        k8s_managed_workspace: true,
        storage_limit_mib: 512,
        capabilities: { secret_write_only: true, remote_oauth: false },
      },
    });
    const missView = render(
      <RuntimeContext.Provider value={k8sUnknownRuntime}>
        <WorkspacesSpace transport={transport} daemonReady />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("missing-worktree-alert")).toHaveTextContent(
      "/repos/introuvable",
    );
    expect(screen.getByTestId("persistent-workspace-badge")).toHaveTextContent(
      "montage non confirmé",
    );
    expect(screen.getByTestId("persistent-workspace-storage-gauge")).toHaveTextContent(
      "Occupation indisponible",
    );
    expect(
      screen.getByTestId("persistent-workspace-storage-gauge").querySelector("progress"),
    ).toBeNull();
    missView.unmount();

    // AUI-3526 : mesure bornée explicitement présentée comme estimation (10 000 entrées / profondeur 16)
    const k8sMeasuredRuntime = makeRuntime({
      remoteSession: {
        auth_mode: "persistent_confined_ui",
        authenticated: true,
        actor_label: "alice@ovpt.fr",
        display_name: "Alice",
        read_only: false,
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: false,
        k8s_managed_workspace: true,
        workspace_dir: "/workspace/work",
        storage_used_bytes: 128 * 1024 * 1024,
        storage_limit_mib: 512,
        capabilities: { secret_write_only: true, remote_oauth: false },
      },
    });
    render(
      <RuntimeContext.Provider value={k8sMeasuredRuntime}>
        <WorkspacesSpace transport={transport} daemonReady />
      </RuntimeContext.Provider>,
    );
    const storageCaption = await screen.findByTestId("persistent-workspace-storage-caption");
    expect(storageCaption).toHaveAttribute(
      "title",
      expect.stringMatching(/10 000 entrées.*profondeur 16/i),
    );
    expect(storageCaption).toHaveTextContent(/Occupation estimée/i);
  });

  it("AUI-3527, AUI-3635, AUI-3984, AUI-4567 & AUI-4568 : actualisation jauge, identifiant complet, retour dossier persistant et cibles nav", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          workspace_dir: "/workspace/work",
          storage_used_bytes: 256 * 1024 * 1024,
          storage_limit_mib: 512,
        }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const wsPersistentId = uuid(811);
    const wsSecondId = uuid(812);
    const wsOffPageId = uuid(813);
    const setWorkspaceSpy = vi.fn();
    let failGetWs = true;

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", repositories: [] }]),
        ListWorkspaces: okQuery({
          items: [
            {
              workspace_id: wsPersistentId,
              repo_id: null,
              root_path: "/workspace/work",
              kind: "directory",
              status: "active",
            },
            {
              workspace_id: wsSecondId,
              repo_id: null,
              root_path: "/workspace/other",
              kind: "directory",
              status: "active",
            },
          ],
          next_cursor: null,
        }),
        GetWorkspace: () => {
          if (failGetWs) return Promise.reject(new Error("Temporaire"));
          return okQuery({
            workspace_id: wsOffPageId,
            project_id: PROJ_A,
            root_path: "/workspace/offpage",
            kind: "directory",
            status: "active",
          });
        },
      },
    });
    const k8sRuntime = makeRuntime({
      remoteSession: {
        auth_mode: "persistent_confined_ui",
        authenticated: true,
        actor_label: "alice@ovpt.fr",
        display_name: "Alice",
        read_only: false,
        csrf_token: "csrf",
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: false,
        k8s_managed_workspace: true,
        workspace_dir: "/workspace/work",
        storage_used_bytes: 64 * 1024 * 1024,
        storage_limit_mib: 512,
        capabilities: { secret_write_only: true, remote_oauth: false },
      },
    });

    const firstView = render(
      <RuntimeContext.Provider value={k8sRuntime}>
        <ProjectContext.Provider
          value={{
            projectId: PROJ_A,
            setProjectId: vi.fn(),
            workspace: {
              id: wsSecondId,
              projectId: PROJ_A,
              rootPath: "/workspace/other",
              repoId: null,
              worktreeId: null,
              status: "active",
            },
            setWorkspace: setWorkspaceSpy,
          }}
        >
          <NavigationTargetContext.Provider
            value={{ kind: "workspace", projectId: PROJ_A, id: wsOffPageId, nonce: 77 }}
          >
            <WorkspacesSpace transport={transport} daemonReady />
          </NavigationTargetContext.Provider>
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );

    // AUI-4568 : échec de GetWorkspace hors page laisse une relance qui aboutit
    const navAlert = await screen.findByTestId("workspace-nav-target-unavailable");
    failGetWs = false;
    await user.click(within(navAlert).getByRole("button", { name: "Réessayer la sélection" }));
    await waitFor(() => {
      expect(setWorkspaceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: wsOffPageId, rootPath: "/workspace/offpage" }),
      );
    });

    // AUI-3527 : actualiser met à jour la jauge de 64 Mio -> 256 Mio
    await user.click(screen.getByRole("button", { name: "Actualiser les espaces" }));
    expect(await screen.findByTestId("persistent-workspace-storage-gauge")).toHaveTextContent(
      "256 Mio / 512 Mio",
    );

    // AUI-3635 : identifiant complet présent dans les détails techniques (pas ws-XXXXXXXX)
    expect(screen.getByText(wsPersistentId)).toBeInTheDocument();

    // AUI-3984 : un autre espace (wsSecondId) étant sélectionné, retour au dossier persistant proposé
    const returnPersistentButton = screen.getAllByRole("button", {
      name: "Revenir au dossier persistant",
    })[0];
    expect(returnPersistentButton).toBeDefined();
    if (returnPersistentButton) {
      await user.click(returnPersistentButton);
    }
    expect(setWorkspaceSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: wsPersistentId, rootPath: "/workspace/work" }),
    );
    firstView.unmount();

    // AUI-4567 : au remontage avec la même cible nonce=77 déjà consommée, aucune réapplication
    setWorkspaceSpy.mockClear();
    render(
      <RuntimeContext.Provider value={k8sRuntime}>
        <ProjectContext.Provider
          value={{
            projectId: PROJ_A,
            setProjectId: vi.fn(),
            workspace: {
              id: wsPersistentId,
              projectId: PROJ_A,
              rootPath: "/workspace/work",
              repoId: null,
              worktreeId: null,
              status: "active",
            },
            setWorkspace: setWorkspaceSpy,
          }}
        >
          <NavigationTargetContext.Provider
            value={{ kind: "workspace", projectId: PROJ_A, id: wsOffPageId, nonce: 77 }}
          >
            <WorkspacesSpace transport={transport} daemonReady />
          </NavigationTargetContext.Provider>
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );
    await screen.findByTestId("persistent-workspace-card");
    expect(setWorkspaceSpy).not.toHaveBeenCalled();
  });

  it("AUI-4885, AUI-3418, AUI-3420 & AUI-3421 : ajout espace démo/incomplet, volet intégration non vide, validation OID et mission résolue", async () => {
    const user = userEvent.setup();
    // AUI-4885 : fiche GetProject générique sans project_id/revision -> alerte explicite (pas de formulaire bloqué silencieux)
    const demoProjectTransport = new FixtureTransport({
      queries: {
        GetProject: okQuery({ status: "ok" }),
      },
    });
    const addView = render(
      <WorkspaceAddForm
        transport={demoProjectTransport}
        projectId={PROJ_A}
        demoMode
        onChange={() => {}}
        onSelected={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId("workspace-add-invalid-project")).toHaveTextContent(
      /indisponible en mode démonstration/i,
    );
    expect(screen.queryByRole("button", { name: "Enregistrer cet espace" })).toBeNull();
    addView.unmount();

    // AUI-3420 : validation stricte GitObjectId SHA-1 (40 hex) et SHA-256 (64 hex)
    expect(isValidGitObjectIdHex("z", "sha1")).toBe(false);
    expect(isValidGitObjectIdHex(OID_SHA1_A, "sha1")).toBe(true);
    expect(isValidGitObjectIdHex(OID_SHA1_A, "sha256")).toBe(false);
    expect(isValidGitObjectIdHex(OID_SHA256, "sha256")).toBe(true);

    // AUI-3418 : avec selectedRun et sans targetOid, pas de volet « Détails techniques de l’intégration » vide ; bascule saisie manuelle disponible
    const integrationTransport = new FixtureTransport({
      queries: {
        ListRuns: okQuery({
          items: [
            { run_id: RUN_1, mission_id: MISSION_A, workflow_version_id: "wf1", state: "running" },
            { run_id: RUN_2, mission_id: MISSION_A, workflow_version_id: "wf2", state: "running" },
          ],
        }),
        ListMissions: okQuery({
          items: [{ mission_id: MISSION_A, title: "Mission Alpha", state: "active" }],
        }),
        ReadPolicySummary: okQuery({ project_policy: { policy_version: "v1" } }),
      },
    });
    const intView = render(
      <WorkspaceIntegration
        transport={integrationTransport}
        activeProject={PROJ_A}
        activeRepoId="repo-1"
        source={{
          path: "/repos/wt-a",
          worktreeId: WT_A,
          headOid: { format: "sha1", hex: OID_SHA1_A },
          branchRef: "refs/heads/feat-a",
          dirty: "clean",
          ownership: "managed",
        }}
        worktrees={[
          {
            path: "/repos/wt-a",
            worktreeId: WT_A,
            headOid: { format: "sha1", hex: OID_SHA1_A },
            branchRef: "refs/heads/feat-a",
            dirty: "clean",
            ownership: "managed",
          },
        ]}
        attempt={0}
        defaultBranch="refs/heads/main"
        onChange={() => {}}
        onPrepared={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Préparer une intégration"));
    expect(screen.queryByText("Détails techniques de l’intégration")).toBeNull();
    // Bascule vers saisie manuelle d’exécution disponible même sans targetOid
    await user.click(
      await screen.findByRole("button", { name: "Saisir une exécution hors liste" }),
    );
    expect(screen.getByLabelText("Identifiant de l’exécution (UUID)")).toBeVisible();
    // OID invalide d’un seul caractère -> erreur explicite et bouton désactivé
    await user.type(screen.getByLabelText("OID cible attendu"), "z");
    expect(screen.getByTestId("integration-oid-error")).toBeVisible();
    expect(screen.getByRole("button", { name: "Préparer l’intégration" })).toBeDisabled();
    intView.unmount();

    // AUI-3421 : listes runs & missions vides -> saisie manuelle résout mission_id via GetRun
    const emptyListsTransport = new FixtureTransport({
      queries: {
        ListRuns: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
        ReadPolicySummary: okQuery({ project_policy: { policy_version: "v1" } }),
        GetRun: okQuery({ run_id: RUN_MANUAL, mission_id: MISSION_B }),
      },
    });
    render(
      <WorkspaceIntegration
        transport={emptyListsTransport}
        activeProject={PROJ_A}
        activeRepoId="repo-1"
        source={{
          path: "/repos/wt-a",
          worktreeId: WT_A,
          headOid: { format: "sha1", hex: OID_SHA1_A },
          branchRef: "refs/heads/feat-a",
          dirty: "clean",
          ownership: "managed",
        }}
        worktrees={[
          {
            path: "/repos/wt-a",
            worktreeId: WT_A,
            headOid: { format: "sha1", hex: OID_SHA1_A },
            branchRef: "refs/heads/feat-a",
            dirty: "clean",
            ownership: "managed",
          },
          {
            path: "/repos/wt-main",
            worktreeId: WT_B,
            headOid: { format: "sha1", hex: OID_SHA1_B },
            branchRef: "refs/heads/main",
            dirty: "clean",
            ownership: "managed",
          },
        ]}
        attempt={0}
        defaultBranch="refs/heads/main"
        onChange={() => {}}
        onPrepared={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Préparer une intégration"));
    expect(screen.getByLabelText("Identifiant de la mission associée (UUID)")).toBeVisible();
    await user.type(screen.getByLabelText("Identifiant de l’exécution (UUID)"), RUN_MANUAL);
    expect(await screen.findByTestId("integration-resolved-mission")).toHaveTextContent(MISSION_B);
    expect(screen.getByRole("button", { name: "Préparer l’intégration" })).toBeEnabled();
  });
});
