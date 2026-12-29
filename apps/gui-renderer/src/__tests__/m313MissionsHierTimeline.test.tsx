// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentNode, QueryResponse } from "../ipc/types";
import { AgentTreePanel } from "../components/AgentTreePanel";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { TimelinePanel } from "../components/TimelinePanel";
import { MissionDependencies } from "../spaces/MissionDependencies";
import { MissionsSpace } from "../spaces/MissionsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "00000000-0000-4000-8000-0000000000a1";
const PROJECT_B = "00000000-0000-4000-8000-0000000000b2";
const MISSION_1 = "00000000-0000-4000-8000-000000000m01";
const MISSION_2 = "00000000-0000-4000-8000-000000000m02";
const DEP_PAGE2 = "00000000-0000-4000-8000-000000000d99";
const AGENT_OFFPAGE = "00000000-0000-4000-8000-000000000a99";
const EVENT_OFFPAGE = "00000000-0000-4000-8000-000000000e99";

function okQuery(result: unknown): QueryResponse {
  return { request_id: "req-m313-mht", result };
}

function makeAgentRecord(
  id: string,
  name: string,
  level: "N+2" | "N+1" | "N" = "N",
  parentId: string | null = null,
) {
  return {
    agent_id: id,
    project_id: PROJECT_A,
    name,
    role: "developer",
    level,
    organization_parent_id: parentId,
    logical_state: "active",
    revision: 1,
    active_invocations: 0,
    queued_invocations: 0,
  };
}

function makeEventEnvelope(eventId: string, sequence: number, eventType = "MissionCreated") {
  return {
    event_id: eventId,
    stream_id: PROJECT_A,
    sequence,
    occurred_at: "2026-12-29T10:00:00Z",
    event_type: eventType,
    aggregate_id: PROJECT_A,
    sensitivity: "normal",
    payload: { summary: `Événement ${eventId}` },
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("M313 — Missions, Dependencies, Hierarchy, AgentTree & Timeline", () => {
  it("R2-V1-AUI-3100: remonte MissionExchanges avec une clé par mission pour éviter de conserver le fil d’une mission précédente du même projet", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [{ project_id: PROJECT_A, name: "Projet Alpha", state: "active" }],
        }),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              project_id: PROJECT_A,
              title: "Mission Un",
              state: "active",
              revision: 1,
              owner_ref: "agent-1",
            },
            {
              mission_id: MISSION_2,
              project_id: PROJECT_A,
              title: "Mission Deux",
              state: "active",
              revision: 1,
              owner_ref: "agent-2",
            },
          ],
        }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        ListAlerts: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 1 }),
        SearchEvents: okQuery({ items: [] }),
        ListConversations: ({ payload }) => {
          const mid = payload.mission_id;
          if (mid === MISSION_1) {
            return okQuery({
              items: [
                {
                  conversation_id: "conv-m1-first",
                  mission_id: MISSION_1,
                  title: "Fil 1 Mission Un",
                  state: "open",
                  updated_at: "2026-12-29T10:00:00Z",
                },
                {
                  conversation_id: "conv-m1-second",
                  mission_id: MISSION_1,
                  title: "Fil 2 Mission Un",
                  state: "open",
                  updated_at: "2026-12-29T10:01:00Z",
                },
              ],
            });
          }
          return okQuery({
            items: [
              {
                conversation_id: "conv-m2-only",
                mission_id: MISSION_2,
                title: "Fil Mission Deux",
                state: "open",
                updated_at: "2026-12-29T10:02:00Z",
              },
            ],
          });
        },
        GetConversation: ({ payload }) => {
          const cid = typeof payload.conversation_id === "string" ? payload.conversation_id : "";
          return okQuery({
            conversation_id: cid,
            mission_id: cid.includes("m1") ? MISSION_1 : MISSION_2,
            title: cid,
            state: "open",
            messages: [
              {
                message_id: `msg-${cid}`,
                author: "uid:1",
                body: `Contenu du fil ${cid}`,
                created_at: "2026-12-29T10:00:00Z",
              },
            ],
          });
        },
      },
    });

    render(<MissionsSpace transport={transport} daemonReady />);
    await screen.findByRole("combobox", { name: "Mission" });

    // Ouvre les échanges de Mission Un et sélectionne son deuxième fil
    await user.click(screen.getByRole("button", { name: "Voir les échanges" }));
    await user.click(
      await screen.findByRole("button", { name: "Afficher les choix pour Conversation" }),
    );
    await user.click(await screen.findByRole("option", { name: /Fil 2 Mission Un/i }));
    expect(await screen.findByText(/Contenu du fil conv-m1-second/)).toBeVisible();

    // Passe à Mission Deux dans le même projet -> le fil de Mission Un ne doit pas fuiter
    await user.click(screen.getByRole("button", { name: "Afficher les choix pour Mission" }));
    await user.click(await screen.findByRole("option", { name: /Mission Deux/i }));

    await waitFor(() => {
      expect(screen.queryByText(/Contenu du fil conv-m1-second/)).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Contenu du fil conv-m2-only/)).toBeVisible();
  });

  it("R2-V1-AUI-0794: persiste la portée « Missions de tous les projets » dans l’URL et la restaure sur popstate", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({
          items: [
            { project_id: PROJECT_A, name: "Projet Alpha", state: "active" },
            { project_id: PROJECT_B, name: "Projet Beta", state: "active" },
          ],
        }),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              project_id: PROJECT_A,
              title: "Mission Un",
              state: "active",
              revision: 1,
              owner_ref: "agent-1",
            },
          ],
        }),
        ListAgents: okQuery({ items: [] }),
        ListInvocations: okQuery({ items: [] }),
        ListAlerts: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 1 }),
        SearchEvents: okQuery({ items: [] }),
      },
    });

    render(<MissionsSpace transport={transport} daemonReady />);
    const allProjectsCheckbox = await screen.findByRole("checkbox", {
      name: "Missions de tous les projets",
    });
    expect(allProjectsCheckbox).not.toBeChecked();

    await user.click(allProjectsCheckbox);
    expect(allProjectsCheckbox).toBeChecked();
    await waitFor(() => {
      expect(window.location.search).toContain("missionAllProjects=1");
    });

    // Retour navigateur vers une URL sans missionAllProjects
    act(() => {
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(allProjectsCheckbox).not.toBeChecked();
    });

    // Avance navigateur vers missionAllProjects=1
    act(() => {
      window.history.replaceState(null, "", "/?missionAllProjects=1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(allProjectsCheckbox).toBeChecked();
    });
  });

  it("R2-V1-AUI-1040: recharge le détail d’une dépendance hors page 1 par lecture ciblée GetDependency depuis l’URL", async () => {
    window.history.replaceState(null, "", `/?missionDependency=${DEP_PAGE2}&missionDependencies=1`);
    const transport = new FixtureTransport({
      queries: {
        ListDependencies: okQuery({
          items: [
            {
              dependency_id: "dep-page-1",
              producer_mission_id: MISSION_1,
              consumer_mission_id: "mission-peer-1",
              state: "pending",
              expected_resource_ref: "doc/p1.md",
            },
          ],
          next_cursor: "cursor-page-2",
        }),
        GetDependency: ({ payload }) => {
          expect(payload.dependency_id).toBe(DEP_PAGE2);
          return okQuery({
            dependency_id: DEP_PAGE2,
            project_id: PROJECT_A,
            producer_mission_id: MISSION_1,
            consumer_mission_id: MISSION_2,
            state: "satisfied",
            expected_resource_ref: "artefact/page2.json",
            satisfied_evidence_id: "ev-p2",
          });
        },
        GetMission: okQuery({
          mission_id: MISSION_2,
          title: "Mission Consommatrice Page 2",
          state: "active",
        }),
      },
    });

    render(
      <MissionDependencies
        transport={transport}
        mission={{
          id: MISSION_1,
          projectId: PROJECT_A,
          title: "Mission Productrice",
          state: "active",
          revision: 1,
          ownerRef: "agent-1",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        missions={[]}
        attempt={0}
        refresh={() => {}}
        onSelectMission={() => {}}
      />,
    );

    const detail = await screen.findByRole("region", { name: "Détail de la dépendance" });
    expect(detail).toBeVisible();
    expect(detail).toHaveTextContent(DEP_PAGE2);
    expect(detail).toHaveTextContent("artefact/page2.json");
  });

  it("R2-V1-AUI-1025: démarre la recherche projet depuis le curseur initial (null) sur page > 1 et avertit si la borne de 10 pages tronque les résultats", async () => {
    const user = userEvent.setup();
    const listCursors: Array<string | null> = [];
    const transport = new FixtureTransport({
      queries: {
        ListAgents: ({ payload }) => {
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : null;
          listCursors.push(cur);
          if (cur === null) {
            return okQuery({
              items: [makeAgentRecord("ag-p1", "Agent Page Une", "N+2")],
              next_cursor: "p2",
            });
          }
          const num = Number(cur.slice(1));
          return okQuery({
            items: [makeAgentRecord(`ag-p${String(num)}`, `Agent Page ${String(num)}`, "N")],
            next_cursor: num < 15 ? `p${String(num + 1)}` : null,
          });
        },
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 1 }),
        SearchEvents: okQuery({ items: [] }),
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

    // Passe sur la page 2
    await user.click(await screen.findByRole("button", { name: "Agents suivants" }));
    await screen.findByText("Agent Page 2");
    listCursors.length = 0;

    // Lance « Rechercher sur tout le projet » depuis la page 2
    const searchAllBtn = screen.getByRole("button", { name: "Rechercher sur tout le projet" });
    await user.click(searchAllBtn);

    // La recherche globale doit démarrer depuis cursor=null (page 1) et avertir de la troncature après 10 pages
    expect(await screen.findByTestId("hierarchy-search-truncated")).toBeVisible();
    expect(listCursors[0]).toBeNull();
  });

  it("R2-V1-AUI-1026: compte les ancêtres non résolus sur tous les niveaux (grands-parents) et avertit lorsque la limite de 10 pages est atteinte", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListAgents: ({ project_id, payload }) => {
          if (project_id === PROJECT_A) {
            return okQuery({
              items: [makeAgentRecord("ag-child", "Agent Enfant", "N", "ag-parent")],
              next_cursor: null,
            });
          }
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : null;
          if (cur === null) {
            // Page globale 1 résout le parent direct, mais son propre parent (ag-grandparent) reste introuvable
            return okQuery({
              items: [makeAgentRecord("ag-parent", "Agent Parent", "N+1", "ag-grandparent")],
              next_cursor: "g2",
            });
          }
          const pageIdx = Number(cur.slice(1));
          return okQuery({
            items: [
              makeAgentRecord(`ag-other-${String(pageIdx)}`, `Autre ${String(pageIdx)}`, "N"),
            ],
            next_cursor: pageIdx < 15 ? `g${String(pageIdx + 1)}` : null,
          });
        },
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 1 }),
        SearchEvents: okQuery({ items: [] }),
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

    // Le grand-parent manquant après 10 pages doit être détecté et signalé explicitement
    const warning = await screen.findByTestId("hierarchy-ancestors-truncated");
    expect(warning).toBeVisible();
    expect(warning).toHaveTextContent(/10 pages/i);
    expect(warning).toHaveTextContent(/1 ancêtre/i);
  });

  it("R2-V1-AUI-1027: résout par requête ciblée GetAgent un agent hors page 1 ouvert par lien direct ?agent=", async () => {
    window.history.replaceState(null, "", `/?agent=${AGENT_OFFPAGE}`);
    const transport = new FixtureTransport({
      queries: {
        ListAgents: okQuery({
          items: [makeAgentRecord("ag-p1", "Agent Page 1", "N+2")],
          next_cursor: "p2",
        }),
        GetAgent: ({ payload }) => {
          expect(payload.agent_id).toBe(AGENT_OFFPAGE);
          return okQuery(makeAgentRecord(AGENT_OFFPAGE, "Agent Hors Page Un", "N"));
        },
        ListInvocations: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 1 }),
        SearchEvents: okQuery({ items: [] }),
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

    // L’inspecteur doit monter et afficher l’agent résolu par GetAgent
    expect(await screen.findByRole("heading", { name: /Agent Hors Page Un/i })).toBeVisible();
  });

  it("R2-V1-AUI-1081: résout un événement hors page via SearchEvents et synchronise la fermeture/changement sur popstate", async () => {
    window.history.replaceState(null, "", `/?timelineEvent=${EVENT_OFFPAGE}`);
    const transport = new FixtureTransport({
      queries: {
        GetActivitySnapshot: okQuery({
          recent_events: [makeEventEnvelope("ev-page-1", 10)],
          sequence: 10,
        }),
        SearchEvents: ({ payload }) => {
          if (payload.query === EVENT_OFFPAGE) {
            return okQuery({
              items: [makeEventEnvelope(EVENT_OFFPAGE, 2, "IntegrationBlocked")],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [makeEventEnvelope("ev-page-1", 10, "MissionCreated")],
            next_cursor: "older",
          });
        },
      },
    });

    render(
      <TimelinePanel
        transport={transport}
        enabled
        connectionStatus="connected"
        projectId={PROJECT_A}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );

    // L’événement hors page doit être trouvé via SearchEvents et ouvert dans le détail modal
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveTextContent(/Intégration bloquée/i);

    // Navigation arrière sans timelineEvent -> doit fermer la fiche
    act(() => {
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("R2-UNL-026: emploie l’ellipse typographique « … » dans les placeholders de AgentTreePanel et TimelinePanel (zéro « ... »)", async () => {
    const sampleAgent: AgentNode = {
      id: "ag-1",
      name: "Agent Alpha",
      role: "developer",
      level: "N",
      parentId: null,
      logicalState: "active",
      invocationState: "idle",
      model: "local",
      depth: 0,
      hasChildren: false,
      blockedReason: null,
    };

    const { unmount } = render(
      <AgentTreePanel
        agents={[sampleAgent]}
        pool={null}
        selectedAgentId={null}
        onSelectAgent={() => {}}
      />,
    );
    const agentFilter = screen.getByTestId("agent-filter-input");
    expect(agentFilter).toHaveAttribute("placeholder", "Nom, rôle, état, modèle…");
    expect(agentFilter.getAttribute("placeholder")).not.toContain("...");
    unmount();

    const { unmount: unmountDemo } = render(
      <TimelinePanel demoMode selectedEventId={null} onSelectEvent={() => {}} />,
    );
    const demoFilter = screen.getByTestId("timeline-filter-input");
    expect(demoFilter).toHaveAttribute("placeholder", "Type, lot, séquence…");
    expect(demoFilter.getAttribute("placeholder")).not.toContain("...");
    unmountDemo();

    const transport = new FixtureTransport({
      queries: {
        GetActivitySnapshot: okQuery({ recent_events: [], sequence: 0 }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });
    render(
      <TimelinePanel
        transport={transport}
        enabled
        connectionStatus="connected"
        projectId={PROJECT_A}
        selectedEventId={null}
        onSelectEvent={() => {}}
      />,
    );
    const connectedFilter = await screen.findByTestId("timeline-filter-input");
    expect(connectedFilter).toHaveAttribute("placeholder", "Type, acteur, contenu…");
    expect(connectedFilter.getAttribute("placeholder")).not.toContain("...");
    await act(async () => {
      await Promise.resolve();
    });
  });
});
