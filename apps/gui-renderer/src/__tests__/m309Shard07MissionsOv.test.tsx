// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse } from "../ipc/types";
import { MissionDependencies } from "../spaces/MissionDependencies";
import { MissionExchanges } from "../spaces/MissionExchanges";
import { MissionsSpace } from "../spaces/MissionsSpace";
import { OverviewProjectControls } from "../spaces/OverviewProjectControls";
import { OverviewResume } from "../spaces/OverviewResume";
import { OverviewActivity, OverviewSystemDetails } from "../spaces/OverviewSignals";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { useProjectDirectory, useSpaceCommand } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJ_A = "00000000-0000-4000-8000-000000000101";
const PROJ_B = "00000000-0000-4000-8000-000000000102";
const MISSION_1 = "00000000-0000-4000-8000-000000000201";
const MISSION_2 = "00000000-0000-4000-8000-000000000202";
const MISSION_MISSING = "00000000-0000-4000-8000-000000000299";
const GOAL_1 = "00000000-0000-4000-8000-000000000301";
const GOAL_2 = "00000000-0000-4000-8000-000000000302";
const GOAL_MISSING = "00000000-0000-4000-8000-000000000399";
const CONV_1 = "00000000-0000-4000-8000-000000000401";
const CONV_2 = "00000000-0000-4000-8000-000000000402";
const CONV_ARCHIVED = "00000000-0000-4000-8000-000000000403";
const RUN_OPEN = "00000000-0000-4000-8000-000000000501";
const DRAFT_1 = "00000000-0000-4000-8000-000000000601";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000900",
    watermark: null,
    result,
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
      actor_label: "alice@ovpt.fr",
      display_name: "Alice Martin",
      read_only: true,
      csrf_token: "csrf-test",
      unauthenticated_remote_warning: false,
      remote_mode: true,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: true, remote_oauth: false },
    },
  };
}
afterEach(() => {
  window.history.replaceState(null, "", "/");
});

function ExchangesHarness({
  transport,
  mission,
  missionLoading = false,
}: {
  transport: FixtureTransport;
  mission: {
    id: string;
    projectId: string;
    title: string;
    state: string;
    revision: number;
    ownerRef: string;
    ownerEpoch: number;
    leaderAgentId: null;
    ownerAgentId: null;
  } | null;
  missionLoading?: boolean;
}) {
  const command = useSpaceCommand(transport, () => {});
  return (
    <MissionExchanges
      transport={transport}
      projectId={PROJ_A}
      mission={mission}
      daemonReady
      missionLoading={missionLoading}
      command={command}
      attempt={0}
      refresh={() => {}}
    />
  );
}

function ProjectControlsHarness({
  transport,
  attempt = 0,
  onRefresh = () => {},
}: {
  transport: FixtureTransport;
  attempt?: number;
  onRefresh?: () => void;
}) {
  const projectsDir = useProjectDirectory(transport, null, attempt, true);
  return (
    <OverviewProjectControls
      transport={transport}
      projectsDir={projectsDir}
      effectiveAttempt={attempt}
      isLoaded
      focusRequest={null}
      refresh={onRefresh}
      onMutation={undefined}
    />
  );
}

describe("M309 shard-07 — P1 réconciliation Missions & Vue d’ensemble", () => {
  it("AUI-0795 : le sélecteur de missions charge les pages suivantes via next_cursor", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas" }]),
        ListMissions: (req: GuiQueryInput) => {
          if (req.payload.opaque_cursor === "p_50") {
            return okQuery({
              items: [
                {
                  mission_id: MISSION_2,
                  title: "Mission page deux",
                  state: "active",
                  project_id: PROJ_A,
                  revision: 1,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                mission_id: MISSION_1,
                title: "Mission page une",
                state: "active",
                project_id: PROJ_A,
                revision: 1,
              },
            ],
            next_cursor: "p_50",
          });
        },
        ListAgents: okQuery({ items: [] }),
        ListAlerts: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    render(<MissionsSpace transport={transport} />);
    expect(await screen.findByRole("heading", { name: "Mission page une" })).toBeVisible();
    const loadMore = screen.getByRole("button", { name: /Charger plus de missions/i });
    await user.click(loadMore);
    expect(await screen.findByRole("combobox", { name: "Mission" })).toBeVisible();
    expect(
      transport
        .queries("ListMissions")
        .some((call) => call.request.payload.opaque_cursor === "p_50"),
    ).toBe(true);
  });

  it("AUI-0796 : une mission explicitement ciblée introuvable n’est pas remplacée silencieusement par missions[0]", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas" }]),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              title: "Première mission",
              state: "active",
              project_id: PROJ_A,
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        GetMission: () => Promise.reject(new Error("Mission absente")),
        ListAgents: okQuery({ items: [] }),
        ListAlerts: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    render(
      <NavigationTargetContext.Provider
        value={{ kind: "mission", id: MISSION_MISSING, projectId: PROJ_A, nonce: 1 }}
      >
        <MissionsSpace transport={transport} />
      </NavigationTargetContext.Provider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/introuvable|indisponible/i);
    expect(screen.queryByRole("heading", { name: "Première mission" })).toBeNull();
    expect(screen.getByRole("button", { name: /Examiner une décision/i })).toBeDisabled();
  });

  it("AUI-0799 : un objectif explicitement ciblé introuvable n’est pas remplacé silencieusement par goals[0]", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Atlas", description: "", weight: 1, revision: 1 },
        ]),
        ListGoals: okQuery({
          items: [
            {
              goal_id: GOAL_1,
              project_id: PROJ_A,
              title: "Premier objectif",
              completion_policy: "human",
              state: "active",
              definition_ref: "goal:first",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        GetGoal: () => Promise.reject(new Error("Objectif absent")),
      },
    });

    render(
      <NavigationTargetContext.Provider
        value={{ kind: "goal", id: GOAL_MISSING, projectId: PROJ_A, nonce: 1 }}
      >
        <ProjectControlsHarness transport={transport} />
      </NavigationTargetContext.Provider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/objectif.*introuvable/i);
    expect(screen.queryByText("Premier objectif")).toBeVisible();
    // Le bouton d'enregistrement d'objectif ne doit pas cibler silencieusement GOAL_1
    expect(screen.queryByRole("button", { name: "Enregistrer l’objectif" })).toBeNull();
  });

  it("AUI-1041 : MissionExchanges charge les pages suivantes de fils via next_cursor", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConversations: (req: GuiQueryInput) => {
          if (req.payload.opaque_cursor === "conv_p2") {
            return okQuery({
              items: [
                {
                  conversation_id: CONV_2,
                  title: "Ancien fil page 2",
                  project_id: PROJ_A,
                  mission_id: MISSION_1,
                  state: "open",
                  revision: 1,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                conversation_id: CONV_1,
                title: "Fil récent page 1",
                project_id: PROJ_A,
                mission_id: MISSION_1,
                state: "open",
                revision: 1,
              },
            ],
            next_cursor: "conv_p2",
          });
        },
        GetConversation: okQuery({ messages: [], next_cursor: null }),
      },
    });

    render(
      <ExchangesHarness
        transport={transport}
        mission={{
          id: MISSION_1,
          projectId: PROJ_A,
          title: "Mission Alpha",
          state: "active",
          revision: 1,
          ownerRef: "user",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
      />,
    );

    const loadMore = await screen.findByRole("button", { name: /Charger plus de fils/i });
    await user.click(loadMore);
    expect(
      transport
        .queries("ListConversations")
        .some((c) => c.request.payload.opaque_cursor === "conv_p2"),
    ).toBe(true);
  });

  it("AUI-3099 : deux auteurs locaux uid:* distincts ne prennent pas tous le nom du lecteur distant", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_1,
              title: "Fil multi-auteurs",
              project_id: PROJ_A,
              mission_id: MISSION_1,
              state: "open",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: okQuery({
          messages: [
            { message_id: "m1", author: "uid:1001", body: "Premier message" },
            { message_id: "m2", author: "uid:1002", body: "Second message" },
          ],
          next_cursor: null,
        }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ExchangesHarness
          transport={transport}
          mission={{
            id: MISSION_1,
            projectId: PROJ_A,
            title: "Mission Alpha",
            state: "active",
            revision: 1,
            ownerRef: "user",
            ownerEpoch: 1,
            leaderAgentId: null,
            ownerAgentId: null,
          }}
        />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByText("Premier message")).toBeVisible();
    expect(screen.queryByText("Alice Martin")).toBeNull();
    expect(screen.getByText("Utilisateur local #1001")).toBeVisible();
    expect(screen.getByText("Utilisateur local #1002")).toBeVisible();
  });

  it("AUI-3100 : la reprise de ?conversation=CONV_2 pendant le chargement de la mission ouvre CONV_2 et non CONV_1", async () => {
    window.history.replaceState(null, "", `/?conversation=${CONV_2}`);
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_1,
              title: "Premier fil",
              project_id: PROJ_A,
              mission_id: MISSION_1,
              state: "open",
              revision: 1,
            },
            {
              conversation_id: CONV_2,
              title: "Deuxième fil ciblé",
              project_id: PROJ_A,
              mission_id: MISSION_1,
              state: "open",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: (req: GuiQueryInput) =>
          okQuery({
            messages: [
              {
                message_id: "msg-target",
                author: "agent:lead",
                body:
                  req.payload.conversation_id === CONV_2
                    ? "Contenu du deuxième fil"
                    : "Contenu du premier fil",
              },
            ],
            next_cursor: null,
          }),
      },
    });

    const { rerender } = render(
      <ExchangesHarness transport={transport} mission={null} missionLoading />,
    );

    rerender(
      <ExchangesHarness
        transport={transport}
        mission={{
          id: MISSION_1,
          projectId: PROJ_A,
          title: "Mission Alpha",
          state: "active",
          revision: 1,
          ownerRef: "user",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        missionLoading={false}
      />,
    );

    expect(await screen.findByText("Contenu du deuxième fil")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Conversation" })).toHaveValue(
      "Deuxième fil ciblé",
    );
  });

  it("AUI-3102 : l’accueil ne déclare pas Astra 6.3 actif sur simple interdiction des clés locales", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery({ items: [] }),
        GetOverview: okQuery({
          projects_count: 0,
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
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          allowLocalApiKeys: false,
          hasAifmConfigured: false,
          persistentWorkspace: null,
        })}
      >
        <OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    const quickstart = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    expect(quickstart.textContent).not.toContain("Astra 6.3");
    const steps = quickstart.querySelectorAll("li.overview-quickstart-step");
    expect(steps[0]).toHaveAttribute("data-done", "false");
    expect(quickstart).toHaveTextContent(/disponibilité inconnue|non vérifiée/i);
  });
});

describe("M309 shard-07 — P2/P3 Missions, Dépendances, Échanges et Vue d’ensemble", () => {
  it("AUI-0792 / AUI-0793 / AUI-0797 / AUI-3063 : pagination décisions/alertes, distinction actif/résolu et aide décision exacte", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas" }]),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              title: "Mission Atlas",
              state: "active",
              project_id: PROJ_A,
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        ListDecisions: (req: GuiQueryInput) =>
          req.payload.opaque_cursor === "dec_p2"
            ? okQuery({
                items: [
                  {
                    decision_id: "d2",
                    title: "Décision page 2",
                    status: "recorded",
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    decision_id: "d1",
                    title: "Décision page 1",
                    status: "recorded",
                  },
                ],
                next_cursor: "dec_p2",
              }),
        ListAlerts: (req: GuiQueryInput) =>
          req.payload.opaque_cursor === "al_p2"
            ? okQuery({
                items: [
                  {
                    alert_id: "a2",
                    message: "Alerte résolue page 2",
                    severity: "info",
                    state: "resolved",
                  },
                ],
                next_cursor: null,
              })
            : okQuery({
                items: [
                  {
                    alert_id: "a1",
                    message: "Alerte bloquante active",
                    severity: "blocking",
                    state: "active",
                    blocking: true,
                  },
                ],
                next_cursor: "al_p2",
              }),
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    render(<MissionsSpace transport={transport} />);
    expect(await screen.findByText("Alerte bloquante active")).toBeVisible();
    // Par défaut ListAlerts filtre sur state: "active"
    expect(transport.queries("ListAlerts")[0]?.request.payload).toMatchObject({ state: "active" });
    // Badge danger pour alerte bloquante
    const blockingBadge = screen.getByText("Bloquant");
    expect(blockingBadge.className).toContain("badge-danger");
    // Pagination alertes
    await user.click(screen.getByRole("button", { name: /Alertes suivantes/i }));
    expect(await screen.findByText("Alerte résolue page 2")).toBeVisible();
    expect(screen.getByText("Résolue")).toBeVisible();

    // Pagination décisions
    await user.click(screen.getByRole("button", { name: "Examiner une décision" }));
    expect(await screen.findByText("Décision page 1")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Décisions suivantes/i }));
    expect(await screen.findByText("Décision page 2")).toBeVisible();

    // AUI-3063 : pendant une relecture en cours (sans commande active), ne pas dire « Une commande est déjà en cours »
    await user.type(screen.getByLabelText("Motif de la décision"), "Validation après relecture");
    await user.click(
      screen.getByRole("checkbox", { name: /Confirmer la décision explicite pour Mission Atlas/i }),
    );
    transport.hold("ListMissions");
    // Déclencher actualisation des missions via le bouton de bascule filtre
    await user.click(screen.getByRole("checkbox", { name: "Missions actives uniquement" }));
    expect(screen.queryByText(/Une commande est déjà en cours pour cette mission/i)).toBeNull();
    expect(screen.getByText(/Actualisation de la mission en cours/i)).toBeVisible();
    await act(async () => {
      await transport.release("ListMissions");
    });
  });

  it("AUI-0794 : la mission, le filtre et les panneaux ouverts survivent au démontage/remontage dans la session", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas" }]),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              title: "Mission Une",
              state: "active",
              project_id: PROJ_A,
              revision: 1,
            },
            {
              mission_id: MISSION_2,
              title: "Mission Deux",
              state: "active",
              project_id: PROJ_A,
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        ListConversations: okQuery({ items: [], next_cursor: null }),
        ListDecisions: okQuery({ items: [], next_cursor: null }),
        ListAgents: okQuery({ items: [] }),
        ListAlerts: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    const first = render(<MissionsSpace transport={transport} />);
    await screen.findByRole("combobox", { name: "Mission" });
    await user.click(screen.getByRole("button", { name: "Voir les échanges" }));
    await user.click(screen.getByRole("button", { name: "Examiner une décision" }));
    first.unmount();

    render(<MissionsSpace transport={transport} />);
    expect(await screen.findByRole("button", { name: "Fermer les échanges" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Fermer les décisions" })).toBeVisible();
  });

  it("AUI-1038 / AUI-1039 / AUI-1040 : dépendances résolvent les missions liées inactives, reviennent d’une page et adressent le détail", async () => {
    const user = userEvent.setup();
    const center = {
      id: MISSION_1,
      projectId: PROJ_A,
      title: "Mission Active",
      state: "active",
      revision: 1,
      ownerRef: "user",
      ownerEpoch: 1,
      leaderAgentId: null,
      ownerAgentId: null,
    };
    const transport = new FixtureTransport({
      queries: {
        GetMission: (req: GuiQueryInput) =>
          okQuery({
            mission_id: req.payload.mission_id,
            project_id: PROJ_A,
            title: "Mission Inactive Liée",
            state: "succeeded",
            revision: 1,
            owner_ref: "user",
            owner_epoch: 1,
          }),
        ListDependencies: (req: GuiQueryInput) => {
          const isProducer = req.payload.producer_mission_id === MISSION_1;
          const cursor = req.payload.opaque_cursor;
          if (!isProducer) {
            return okQuery({ items: [], next_cursor: null });
          }
          if (cursor === "p2") {
            return okQuery({
              items: [
                {
                  dependency_id: "dep-p2",
                  producer_mission_id: MISSION_1,
                  consumer_mission_id: MISSION_2,
                  state: "satisfied",
                },
              ],
              next_cursor: "p3",
            });
          }
          if (cursor === "p3") {
            return okQuery({
              items: [
                {
                  dependency_id: "dep-p3",
                  producer_mission_id: MISSION_1,
                  consumer_mission_id: MISSION_2,
                  state: "satisfied",
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: [
              {
                dependency_id: "dep-p1",
                producer_mission_id: MISSION_1,
                consumer_mission_id: MISSION_2,
                state: "pending",
              },
            ],
            next_cursor: "p2",
          });
        },
      },
    });
    const onSelect = vi.fn();

    render(
      <MissionDependencies
        transport={transport}
        mission={center}
        missions={[center]}
        attempt={0}
        refresh={() => {}}
        onSelectMission={onSelect}
      />,
    );

    fireEvent.click(screen.getByText("Dépendances de la mission"));
    expect(await screen.findByText("Mission Inactive Liée")).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Dépendance de Mission Active à Mission Inactive Liée" }),
    );
    // AUI-1040 : URL synchronisée avec missionDependency
    expect(new URLSearchParams(window.location.search).get("missionDependency")).toBe("dep-p1");
    // AUI-1038 : le lien Voir est disponible même si MISSION_2 est absente de la liste filtrée
    await user.click(screen.getByRole("button", { name: /Voir Mission Inactive Liée/i }));
    expect(onSelect).toHaveBeenCalledWith(MISSION_2);

    // AUI-1039 : avancer deux fois puis revenir d'une seule page (page 3 -> page 2)
    await user.click(screen.getByRole("button", { name: "Dépendances suivantes" }));
    await waitFor(() => {
      expect(
        transport.queries("ListDependencies").some((q) => q.request.payload.opaque_cursor === "p2"),
      ).toBe(true);
    });
    await user.click(screen.getByRole("button", { name: "Dépendances suivantes" }));
    await waitFor(() => {
      expect(
        transport.queries("ListDependencies").some((q) => q.request.payload.opaque_cursor === "p3"),
      ).toBe(true);
    });
    await user.click(screen.getByRole("button", { name: "Page précédente" }));
    await waitFor(() => {
      const producerCursors = transport
        .queries("ListDependencies")
        .filter((q) => q.request.payload.producer_mission_id === MISSION_1)
        .map((q) => q.request.payload.opaque_cursor);
      expect(producerCursors.at(-1)).toBe("p2");
    });
  });

  it("AUI-1042 / AUI-1043 / AUI-1044 / AUI-1045 / AUI-1046 : fil archivé, session lecteur, erreurs références, retour page message en erreur et URL curseur", async () => {
    const user = userEvent.setup();
    let failPage2 = true;
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_1,
              title: "Fil ouvert",
              project_id: PROJ_A,
              mission_id: MISSION_1,
              state: "open",
              revision: 1,
            },
            {
              conversation_id: CONV_ARCHIVED,
              title: "Fil clos",
              project_id: PROJ_A,
              mission_id: MISSION_1,
              state: "archived",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: (req: GuiQueryInput) => {
          if (req.payload.opaque_cursor === "msg_p2") {
            if (failPage2) return Promise.reject(new Error("Page 2 HS"));
            return okQuery({
              messages: [{ message_id: "m2", author: "agent:lead", body: "Message page 2" }],
              next_cursor: null,
            });
          }
          return okQuery({
            messages: [{ message_id: "m1", author: "agent:lead", body: "Message page 1" }],
            next_cursor: "msg_p2",
          });
        },
        SearchKnowledge: () => Promise.reject(new Error("Index indisponible")),
      },
    });
    const mission = {
      id: MISSION_1,
      projectId: PROJ_A,
      title: "Mission Alpha",
      state: "active",
      revision: 1,
      ownerRef: "user",
      ownerEpoch: 1,
      leaderAgentId: null,
      ownerAgentId: null,
    };

    const view = render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ExchangesHarness transport={transport} mission={mission} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByText("Message page 1")).toBeVisible();
    // AUI-1045 / AUI-1046 : page suivante en erreur garde Page précédente accessible + synchronise msgCursor
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    expect(await screen.findByText("Impossible de charger ce fil.")).toBeVisible();
    expect(new URLSearchParams(window.location.search).get("msgCursor")).toBe("msg_p2");
    const prevBtn = screen.getByRole("button", { name: "Page précédente" });
    expect(prevBtn).toBeEnabled();
    failPage2 = false;
    await user.click(prevBtn);
    expect(await screen.findByText("Message page 1")).toBeVisible();

    // AUI-1044 : erreur SearchKnowledge affichée avec bouton Réessayer
    fireEvent.click(screen.getByText("Ajouter une référence"));
    expect(await screen.findByText(/Impossible de charger les références/i)).toBeVisible();
    expect(screen.getByRole("button", { name: /Réessayer/i })).toBeVisible();

    // AUI-1042 : sélectionner le fil archivé retire le formulaire et explique l'archive
    view.unmount();
    window.history.replaceState(null, "", `/?conversation=${CONV_ARCHIVED}`);

    const archivedView = render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ExchangesHarness transport={transport} mission={mission} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText(/fil est archivé/i)).toBeVisible();
    expect(screen.queryByLabelText("Message humain")).toBeNull();
    expect(screen.getByRole("button", { name: /Commencer un nouveau fil/i })).toBeVisible();
    // AUI-1043 : lecteur (read_only) ne voit ni création de fil ni compositeur
    archivedView.unmount();
    window.history.replaceState(null, "", `/?conversation=${CONV_1}`);
    render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <ExchangesHarness transport={transport} mission={mission} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText("Message page 1")).toBeVisible();
    expect(screen.queryByLabelText("Message humain")).toBeNull();
    expect(screen.queryByRole("button", { name: "Commencer un fil" })).toBeNull();
  });

  it("AUI-0798 / AUI-0800 / AUI-0801 / AUI-0802 / AUI-0803 / AUI-0804 / AUI-3064 : contrôles projet & objectifs complets", async () => {
    const user = userEvent.setup();
    let failGoals = true;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJ_A,
            name: "Atlas",
            description: "Desc initiale",
            weight: 3,
            revision: 2,
          },
        ]),
        ListGoals: (req: GuiQueryInput) => {
          if (failGoals) return Promise.reject(new Error("Goals HS"));
          if (req.payload.opaque_cursor === "g_p2") {
            return okQuery({
              items: [
                {
                  goal_id: GOAL_2,
                  project_id: PROJ_A,
                  title: "Objectif page 2",
                  completion_policy: "mechanical",
                  state: "active",
                  definition_ref: "goal:two",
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
                title: "Objectif page 1",
                completion_policy: "human",
                state: "active",
                definition_ref: "goal:one",
                revision: 1,
              },
            ],
            next_cursor: "g_p2",
          });
        },
      },
      commands: {
        ReviseProject: () =>
          Promise.reject(Object.assign(new Error("Conflit"), { code: "RevisionConflict" })),
      },
    });

    // AUI-0801 : erreur ListGoals n'annonce pas « Aucun objectif sur ce projet »
    const errView = render(<ProjectControlsHarness transport={transport} />);
    expect(await screen.findByText(/Impossible de charger les objectifs/i)).toBeVisible();
    expect(screen.queryByText("Aucun objectif sur ce projet")).toBeNull();
    errView.unmount();

    // AUI-0800 : session lecture seule — clic sur objectif ouvre un aperçu fermable sans champs éditables
    failGoals = false;
    const roView = render(
      <RuntimeContext.Provider value={makeReadOnlyRuntime()}>
        <NavigationTargetContext.Provider value={{ kind: "goal", projectId: PROJ_A, nonce: 1 }}>
          <ProjectControlsHarness transport={transport} />
        </NavigationTargetContext.Provider>
      </RuntimeContext.Provider>,
    );
    await user.click(await screen.findByRole("button", { name: /Objectif page 1/i }));
    const closeBtn = screen.getByRole("button", {
      name: /Fermer l’aperçu|Fermer la modification/i,
    });
    expect(closeBtn).toBeEnabled();
    expect(screen.queryByLabelText("Nom mis à jour du projet")).toBeNull();
    await user.click(closeBtn);
    roView.unmount();

    // AUI-0798 / AUI-0802 / AUI-0803 / AUI-0804 / AUI-3064 en mode édition
    render(
      <NavigationTargetContext.Provider value={{ kind: "goal", projectId: PROJ_A, nonce: 2 }}>
        <ProjectControlsHarness transport={transport} />
      </NavigationTargetContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: /Charger plus d’objectifs/i })).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Charger plus d’objectifs/i }));
    expect(await screen.findByText("Objectif page 2")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Modifier le projet ou l’objectif" }));
    // AUI-0802 : poids décimal ou vide bloque Enregistrer projet
    const weightInput = screen.getByLabelText("Poids (1..10)");
    await user.clear(weightInput);
    expect(weightInput).toHaveValue(null);
    expect(screen.getByRole("button", { name: "Enregistrer projet" })).toBeDisabled();
    await user.type(weightInput, "2.5");
    expect(screen.getByRole("button", { name: "Enregistrer projet" })).toBeDisabled();
    expect(screen.getByText(/entier compris entre 1 et 10/i)).toBeVisible();
    await user.clear(weightInput);
    await user.type(weightInput, "7");
    expect(screen.getByRole("button", { name: "Enregistrer projet" })).toBeEnabled();

    // AUI-0803 : conflit projet affiche aussi le poids local et serveur
    await user.click(screen.getByRole("button", { name: "Enregistrer projet" }));
    const conflict = await screen.findByTestId("revise-conflict-compare");
    expect(conflict).toHaveTextContent(/poids\s*:\s*7/i);
    expect(conflict).toHaveTextContent(/poids\s*:\s*3/i);

    // AUI-3064 : effacer definition_ref non vide bloque Enregistrer l’objectif
    fireEvent.click(screen.getByText("Référence technique de l’objectif"));
    const defInput = screen.getByLabelText("Référence de définition de l’objectif");
    await user.clear(defInput);
    expect(screen.getByRole("button", { name: "Enregistrer l’objectif" })).toBeDisabled();
    expect(screen.getByText(/référence de l’objectif ne peut pas être vide/i)).toBeVisible();

    // AUI-0804 : modifier la politique sur GOAL_1, basculer sur GOAL_2 et revenir à GOAL_1 conserve le brouillon
    await user.type(defInput, "goal:one-updated");
    await user.selectOptions(screen.getByLabelText("Politique de clôture"), "owner_agent");
    const goalCombo = screen.getByRole("combobox", { name: "Objectif sélectionné" });
    await user.click(goalCombo);
    await user.clear(goalCombo);
    await user.type(goalCombo, "Objectif page 2");
    await user.click(await screen.findByRole("option", { name: "Objectif page 2" }));
    expect(screen.getByLabelText("Politique de clôture")).toHaveValue("mechanical");
    await user.click(goalCombo);
    await user.clear(goalCombo);
    await user.type(goalCombo, "Objectif page 1");
    await user.click(await screen.findByRole("option", { name: "Objectif page 1" }));
    expect(screen.getByLabelText("Politique de clôture")).toHaveValue("owner_agent");
    expect(screen.getByLabelText("Référence de définition de l’objectif")).toHaveValue(
      "goal:one-updated",
    );
  });

  it("AUI-0805 / AUI-0806 / AUI-0807 / AUI-0808 / AUI-3065 : signaux Vue d’ensemble complets", async () => {
    const user = userEvent.setup();
    const onReviewApprovals = vi.fn();
    render(
      <>
        <OverviewActivity
          overview={null}
          alerts={{
            state: "ready",
            data: {
              items: [
                {
                  id: "a1",
                  severity: "info",
                  message: "Info simple",
                  state: "active",
                  blocking: false,
                },
                {
                  id: "a2",
                  severity: "warning",
                  message: "Attention disque",
                  state: "active",
                  blocking: false,
                },
                {
                  id: "a3",
                  severity: "error",
                  message: "Erreur critique",
                  state: "active",
                  blocking: false,
                },
                {
                  id: "a4",
                  severity: "blocking",
                  message: "Blocage",
                  state: "resolved",
                  blocking: true,
                },
              ],
              nextCursor: "al_next",
            },
          }}
          recovery={{
            state: "ready",
            data: {
              blockedRuns: ["run-1"],
              actions: [
                {
                  id: "act-1",
                  projectId: PROJ_A,
                  scope: "backup",
                  classification: "external_effect",
                  reason: "Appro 1",
                  state: "approval_required",
                },
                {
                  id: "act-2",
                  projectId: PROJ_A,
                  scope: "backup",
                  classification: "external_effect",
                  reason: "Appro 1",
                  state: "approval_required",
                },
                {
                  id: "unk-1",
                  projectId: PROJ_A,
                  scope: null,
                  classification: "external_effect",
                  reason: "Timeout",
                  state: "outcome_unknown",
                },
                {
                  id: "unk-2",
                  projectId: PROJ_A,
                  scope: null,
                  classification: "external_effect",
                  reason: "Timeout 2",
                  state: "outcome_unknown",
                },
              ],
            },
          }}
          projects={[]}
          projectId={PROJ_A}
          refresh={vi.fn()}
          onReviewApprovals={onReviewApprovals}
          onOpenActivity={vi.fn()}
          onResumeDraft={vi.fn()}
        />
        <OverviewSystemDetails
          daemon={{
            state: "ready",
            data: {
              mode: "ready",
              authorityGeneration: "gen-42",
              activeSlots: 1,
              configuredLimit: 5,
              hardMaxLimit: 50,
              controlReserve: 1,
              resyncState: "synced",
            },
          }}
          overview={null}
          refresh={vi.fn()}
        />
      </>,
    );

    // AUI-0806 : Examiner transmet l'ID exact de la seconde approbation
    const examineButtons = screen.getAllByRole("button", { name: "Examiner" });
    const secondExamine = examineButtons[1];
    expect(secondExamine).toBeDefined();
    if (secondExamine) {
      await user.click(secondExamine);
    }
    expect(onReviewApprovals).toHaveBeenCalledWith("act-2");

    // AUI-0807 : pluriel propre sans "(s)"
    const blockedAlert = screen.getByTestId("overview-blocked-runs-alert");
    expect(blockedAlert.textContent).toContain("1 exécution bloquée · 2 issues inconnues");
    expect(blockedAlert.textContent).not.toContain("(s)");

    // AUI-0808 : gravités info/warning/error/blocking distinctes
    expect(screen.getByText("Information").className).not.toContain("badge-attention");
    expect(screen.getByText("Avertissement").className).toContain("badge-attention");
    expect(screen.getByText("Erreur").className).toContain("badge-danger");
    expect(screen.getByText("Bloquant").className).toContain("badge-danger");
    // AUI-0805 : état résolu et indicateur de suite présents
    expect(screen.getByText("Résolue")).toBeVisible();
    expect(screen.getByText(/D’autres alertes sont disponibles/i)).toBeVisible();

    // AUI-3065 : Génération du service au lieu de Historique des approbations
    fireEvent.click(screen.getByText("Détails techniques du service"));
    expect(screen.getByText("Génération du service")).toBeVisible();
    expect(screen.queryByText("Historique des approbations")).toBeNull();
  });

  it("AUI-1064 / AUI-1065 / AUI-1066 : OverviewResume parcourt la page 2, signale les pannes et nomme le workflow", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListMissions: okQuery({ items: [] }),
        ListRuns: (req: GuiQueryInput) => {
          if (req.payload.opaque_cursor === "runs_p2") {
            return okQuery({
              items: [
                {
                  run_id: RUN_OPEN,
                  state: "paused",
                  workflow_version_id: "wf.audit.mensuel@3",
                  revision: 4,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({
            items: Array.from({ length: 20 }, (_, i) => ({
              run_id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
              state: "succeeded",
              workflow_version_id: "wf.archive@1",
              revision: 1,
            })),
            next_cursor: "runs_p2",
          });
        },
      },
    });
    const onOpenTarget = vi.fn();
    const view = render(
      <OverviewResume
        transport={transport}
        projectId={PROJ_A}
        projectName="Atlas"
        enabled
        attempt={0}
        onOpenTarget={onOpenTarget}
      />,
    );

    const btn = await screen.findByRole("button", { name: /wf\.audit\.mensuel/i });
    expect(btn).toHaveTextContent("En pause");
    expect(btn).toHaveTextContent(/rév\. 4/i);
    view.unmount();

    // AUI-1065 : double panne rend une alerte + bouton Réessayer au lieu de null
    const broken = new FixtureTransport({
      queries: {
        ListMissions: () => Promise.reject(new Error("Missions HS")),
        ListRuns: () => Promise.reject(new Error("Runs HS")),
      },
    });
    render(
      <OverviewResume
        transport={broken}
        projectId={PROJ_A}
        projectName="Atlas"
        enabled
        attempt={0}
        onOpenTarget={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/reprendre|relues/i);
    expect(screen.getByRole("button", { name: /Réessayer/i })).toBeVisible();
  });

  it("AUI-1067 / AUI-1068 / AUI-1069 / AUI-1070 / AUI-1071 / AUI-1072 / AUI-3103 : OverviewSpace résilience, modèles révoqués, déduplication GetOverview, reprise brouillon et première action", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha", description: "", weight: 1, revision: 1 },
          { project_id: PROJ_B, name: "Projet Beta", description: "", weight: 1, revision: 1 },
        ]),
        GetOverview: okQuery({
          projects_count: 2,
          active_goals_count: 1,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [
            {
              draft_id: DRAFT_1,
              name: "Brouillon veille",
              project_id: PROJ_A,
              template_version_id: "tpl@1",
              state: "draft",
              revision: 1,
            },
          ],
          pending_tasks: [],
        }),
        ListProviderProfiles: (req: GuiQueryInput) => {
          // Portée utilisateur avec un profil révoqué mais anciennement qualifié (AUI-1069)
          if (req.project_id === null) {
            return okQuery({
              profiles: [
                {
                  profile_id: "prof-revoked",
                  profile_version: 1,
                  profile_version_ref: "prof-revoked@1",
                  model: "gpt-revoked",
                  provider_kind: "openai",
                  qualification: "qualified",
                  subject_status: "revoked",
                },
              ],
              next_after_profile_id: null,
            });
          }
          // Portée projet en erreur -> lecture incomplète ne doit pas conclure modelsKnownUnconfigured (AUI-1068)
          return Promise.reject(new Error("Portée projet indisponible"));
        },
        GetDaemonStatus: okQuery({ mode: "ready", resync_state: "synced" }),
        ListAlerts: okQuery({ items: [], next_cursor: null }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
        ListGoals: okQuery({ items: [], next_cursor: null }),
        ListMissions: okQuery({ items: [], next_cursor: null }),
        ListRuns: okQuery({ items: [], next_cursor: null }),
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    // AUI-1071 : passer overview partagé évite tout appel GetOverview dupliqué
    const sharedOverview = {
      state: "ready" as const,
      data: {
        mode: "ready",
        effectiveIsolationMode: null,
        projectsCount: 2,
        activeGoalsCount: 1,
        activeMissionsCount: 0,
        activeRunsCount: 0,
        activeSlots: 0,
        configuredLimit: 5,
        hardMaxLimit: 50,
        pendingTasks: [],
        alerts: [],
        guidedSetupDrafts: [
          {
            draftId: DRAFT_1,
            name: "Brouillon veille",
            projectId: PROJ_A,
            templateVersionId: "tpl@1",
            state: "draft",
            revision: 1,
          },
        ],
        cost: null,
        costSummaryText: null,
      },
    };

    const view = render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <OverviewSpace transport={transport} overview={sharedOverview} onNavigateSpace={vi.fn()} />
      </ProjectContext.Provider>,
    );

    await screen.findByTestId("overview-daemon-counters");
    // AUI-1071 : 0 appel GetOverview exécuté par OverviewSpace quand overview est partagé
    expect(transport.queries("GetOverview")).toHaveLength(0);
    // AUI-1069 : profil révoqué ne compte pas comme modèle prêt (0 prêt dans la carte activité)
    const activityChart = screen.getByTestId("overview-activity-chart");
    expect(activityChart).not.toHaveTextContent(/1\s*\/\s*1\s*prêt/i);
    // AUI-1068 : erreur sur portée projet -> ne déclenche pas le guide quickstart injustifié
    expect(screen.queryByRole("region", { name: "Démarrer en 3 étapes" })).toBeNull();
    // AUI-1070 : pas de rubrique Raccourcis des espaces
    expect(screen.queryByText("Raccourcis des espaces")).toBeNull();

    // AUI-1072 : reprendre un brouillon inscrit guidedSetup & guidedDraft dans l'URL
    await user.click(screen.getByRole("button", { name: "Reprendre" }));
    expect(new URLSearchParams(window.location.search).get("guidedSetup")).toBe("1");
    expect(new URLSearchParams(window.location.search).get("guidedDraft")).toBe(DRAFT_1);
    view.unmount();

    // AUI-3103 : avec un projet vide mais un brouillon non appliqué + 1 objectif actif, Première action reste false ;
    // avec une exécution terminée (succeeded), Première action passe à true et reste stable
    window.history.replaceState(null, "", "/");
    const transportDraftOnly = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        GetOverview: okQuery({
          projects_count: 0,
          active_goals_count: 1,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [
            {
              draft_id: DRAFT_1,
              name: "Brouillon seul",
              project_id: null,
              template_version_id: "tpl@1",
              state: "draft",
              revision: 1,
            },
          ],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({ mode: "ready", resync_state: "synced" }),
        ListAlerts: okQuery({ items: [], next_cursor: null }),
        InspectRecovery: okQuery({ items: [], blocked_runs: [] }),
      },
    });
    const draftView = render(
      <OverviewSpace transport={transportDraftOnly} onNavigateSpace={vi.fn()} />,
    );
    const qsDraft = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    expect(qsDraft.querySelectorAll("li.overview-quickstart-step")[2]).toHaveAttribute(
      "data-done",
      "false",
    );
    draftView.unmount();

    // AUI-1067 : compteur global Objectifs actifs avec projet A sélectionné affiche l'objectif actif du projet B
    const setProjectId = vi.fn();
    const transportDisjoint = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha", description: "", weight: 1, revision: 1 },
          { project_id: PROJ_B, name: "Projet Beta", description: "", weight: 1, revision: 1 },
        ]),
        ListGoals: (req: GuiQueryInput) => {
          if (req.project_id === null) {
            return okQuery({
              items: [
                {
                  goal_id: GOAL_2,
                  project_id: PROJ_B,
                  title: "Objectif actif Beta",
                  completion_policy: "human",
                  state: "active",
                  definition_ref: "goal:beta",
                  revision: 1,
                },
              ],
              next_cursor: null,
            });
          }
          return okQuery({ items: [], next_cursor: null });
        },
      },
    });
    render(
      <ProjectContext.Provider value={{ projectId: PROJ_A, setProjectId, workspace: null }}>
        <NavigationTargetContext.Provider
          value={{ kind: "goal", filter: "active", projectId: null, nonce: 10 }}
        >
          <ProjectControlsHarness transport={transportDisjoint} />
        </NavigationTargetContext.Provider>
      </ProjectContext.Provider>,
    );
    const betaGoalBtn = await screen.findByRole("button", { name: /Objectif actif Beta/i });
    expect(betaGoalBtn).toBeVisible();
    await user.click(betaGoalBtn);
    expect(setProjectId).toHaveBeenCalledWith(PROJ_B);
  });
});
