// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { BudgetAllocationChart } from "../components/charts/BudgetAllocationChart";
import { ProviderFleetChart } from "../components/charts/ProviderFleetChart";
import { AiLogicAssistModal } from "../components/ui/AiLogicAssistModal";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import type { ProviderProfileRow } from "../ipc/providerProfileViews";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { AgentCreationForm } from "../spaces/AgentCreationForm";
import { OverviewResume } from "../spaces/OverviewResume";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import type { useSpaceCommand } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000001";
const PROJ_A = "00000000-0000-4000-8000-000000000101";
const MISSION_A = "00000000-0000-4000-8000-000000000201";
const TASK_A = "00000000-0000-4000-8000-000000000301";
const RUN_A = "00000000-0000-4000-8000-000000000401";
const AUTH_GEN = "00000000-0000-4000-8000-000000000900";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000099",
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(input: GuiCommandInput, newRevision = 1): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-0000000000aa",
    command_id: input.command_id,
    accepted_at: "2026-12-29T18:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: newRevision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: STREAM_ID, sequence: 11 },
    result_ref: null,
  };
}

function makePersistentWorkspace(
  overrides?: Partial<PersistentWorkspaceStatus>,
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-0042-0042-004200420042",
    tenant_id: "22223333-4444-5555-6666-777788889999",
    label: "Atelier Confidentiel",
    return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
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
    enterprise_policy_locked: true,
    capabilities: { secret_write_only: true, remote_oauth: false },
    ...overrides,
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

function makeProfileRow(overrides?: Partial<ProviderProfileRow>): ProviderProfileRow {
  const id = overrides?.id ?? "00000000-0000-4000-8000-000000000701";
  const version = overrides?.version ?? 1;
  return {
    id,
    version,
    reference: `${id}@${String(version)}`,
    provider: "ollama",
    model: "qwen2.5:14b",
    dataLocality: "local_only",
    placementClass: "local_loopback",
    tls: null,
    maxInflight: 2,
    extraHeaders: {},
    declaredCapabilities: [],
    qualification: "required",
    subjectStatus: null,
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

describe("M313 Phase 1 Jalon 2 — Providers / Wizard / Budget / Agents / OverviewResume / AiLogicAssist", () => {
  it("R2-V1-AUI-1131: ProviderSetupWizard suit la création en vol et déclenche RevokeSubject différé à réception du reçu si fermé avant la fin de SetProviderProfile", async () => {
    const user = userEvent.setup();
    let resolveCreate!: (receipt: CommandReceipt) => void;
    let createInput!: GuiCommandInput;
    const onClose = vi.fn();

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ owner_uid: 1000, authority_generation: AUTH_GEN }),
        ReadPolicySummary: okQuery({ effective_isolation_mode: "standard" }),
      },
      commands: {
        SetProviderProfile: (input) => {
          createInput = input;
          return new Promise<CommandReceipt>((resolve) => {
            resolveCreate = resolve;
          });
        },
        RevokeSubject: (input) => okReceipt(input, 1),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderSetupWizard
          isOpen
          onClose={onClose}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    // Étape 1 -> Étape 2 (Ollama par défaut, supporte la sonde)
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-test-detect"));

    await waitFor(() => {
      expect(transport.commands("SetProviderProfile")).toHaveLength(1);
    });

    // Annuler/fermer AVANT que SetProviderProfile n'ait renvoyé son reçu (committedStateRef.version === 0).
    await user.click(screen.getByRole("button", { name: "Fermer l’assistant fournisseur" }));

    // La création finit alors que l'utilisateur a déjà demandé la fermeture -> doit lancer RevokeSubject.
    await act(async () => {
      resolveCreate(okReceipt(createInput, 1));
      await Promise.resolve();
    });

    await waitFor(() => {
      const revocations = transport.commands("RevokeSubject");
      expect(revocations).toHaveLength(1);
      expect(revocations[0]?.request.payload).toMatchObject({
        subject_kind: "provider_profile",
        subject_id: createInput.aggregate_id,
      });
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("R2-V1-AUI-1126: ProviderSetupWizard invalide activeProbeTokenRef et vide detectedResult à chaque modification d’endpoint", async () => {
    const user = userEvent.setup();
    let resolveProbeWrite!: (receipt: CommandReceipt) => void;
    let writeInput!: GuiCommandInput;

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ owner_uid: 1000, authority_generation: AUTH_GEN }),
        ReadPolicySummary: okQuery({ effective_isolation_mode: "standard" }),
      },
      commands: {
        SetProviderProfile: (input) => {
          writeInput = input;
          return new Promise<CommandReceipt>((resolve) => {
            resolveProbeWrite = resolve;
          });
        },
        RevokeSubject: (input) => okReceipt(input, 1),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-test-detect"));

    await waitFor(() => {
      expect(transport.commands("SetProviderProfile")).toHaveLength(1);
    });

    // Modifier l'adresse du serveur pendant que la sonde de l'ancienne adresse est en vol.
    const endpointInput = screen.getByTestId<HTMLInputElement>("provider-wizard-endpoint");
    await user.clear(endpointInput);
    await user.type(endpointInput, "http://127.0.0.1:11435");

    // La sonde de l'ancienne adresse échoue/renvoie un refus : elle ne doit PAS écraser probeFeedback !
    await act(async () => {
      resolveProbeWrite({
        ...okReceipt(writeInput, 0),
        state: "rejected",
      });
      await Promise.resolve();
    });

    // Aucun bandeau d'erreur provenant de l'ancienne sonde ne doit apparaître et le bouton de sonde reste actif.
    expect(screen.queryByText(/Le service local a refusé cette configuration/i)).toBeNull();
    expect(screen.getByTestId("provider-wizard-test-detect")).toBeEnabled();
  });

  it("R2-V1-AUI-1030: AgentCreationForm utilise la révision de GetOverview (OverviewTaskSummary.revision) sans imposer de saisie manuelle de révision technique", async () => {
    const user = userEvent.setup();
    const submitSpy = vi.fn().mockResolvedValue(true);
    const fakeCommand = {
      state: { kind: "idle" as const },
      submit: submitSpy,
      submitReceipt: vi.fn(),
      retryPreserved: vi.fn(),
      inspectReceipt: vi.fn(),
      reset: vi.fn(),
    } as unknown as ReturnType<typeof useSpaceCommand>;

    const transport = new FixtureTransport({
      queries: {
        GetOverview: okQuery({
          tasks: [
            {
              task_id: TASK_A,
              mission_id: MISSION_A,
              title: "Auditer les dépendances",
              state: "ready",
              revision: 7,
            },
          ],
        }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });

    render(
      <AgentCreationForm
        transport={transport}
        projectId={PROJ_A}
        mission={{
          id: MISSION_A,
          projectId: PROJ_A,
          title: "Mission Sécurité",
          state: "active",
          revision: 3,
          ownerRef: "user:operator",
          ownerEpoch: 1,
          leaderAgentId: null,
          ownerAgentId: null,
        }}
        command={fakeCommand}
        attempt={0}
      />,
    );

    // Le champ obligatoire « Révision de tâche * » ne doit plus exister dans le formulaire principal.
    expect(screen.queryByLabelText("Révision de tâche *")).toBeNull();

    const taskCombo = await screen.findByRole("combobox", { name: "Tâche" });
    await user.click(taskCombo);
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: /Auditer les dépendances/i }));

    const createBtn = screen.getByRole("button", { name: "Créer agent" });
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });

    await user.click(createBtn);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const firstSubmitCall = submitSpy.mock.calls[0] as
      [string, { readonly payload: Record<string, unknown> }] | undefined;
    expect(firstSubmitCall?.[0]).toBe("CreateAgent");
    expect(firstSubmitCall?.[1].payload).toMatchObject({
      task_id: TASK_A,
      task_revision: 7,
    });
  });

  it("R2-V1-AUI-1013: BudgetSettings affiche séparément Plafond actuel (lu du serveur via global_budget_limit_micros / budget_account) et Aperçu de modification", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ authority_generation: AUTH_GEN }),
        ReadSettings: okQuery({
          revision: 4,
          execution_pool: {
            max_active_executions: 5,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 2,
            checkpoint_escalation_s: 300,
            project_weight: 1,
          },
          model_policy_versions_count: 2,
          global_budget_limit_micros: 42_000_000,
          budget_account: {
            account_id: "acct-global",
            scope_type: "global",
            scope_id: "global",
            currency: "USD",
            limit_micros: 42_000_000,
            spent_micros: 5_000_000,
            reserved_micros: 1_000_000,
            revision: 3,
          },
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(<BudgetSettings transport={transport} />);

    // Le plafond actuel lu du serveur (42,00 $US) doit être affiché et reflété dans le graphique, jamais confondu avec 10 USD.
    await waitFor(() => {
      const currentBlock = screen.getByTestId("budget-current-limit");
      expect(currentBlock).toHaveTextContent(/Plafond actuel/i);
      expect(currentBlock).toHaveTextContent(/42,00/);
    });

    const chart = screen.getByTestId("budget-allocation-chart");
    expect(chart).toHaveTextContent(/Plafond actuel/i);
    expect(chart).toHaveTextContent(/42,00/);
    expect(chart).not.toHaveTextContent(/réf\. 10/i);

    // Saisir un nouveau plafond sépare explicitement « Plafond actuel » (42 $) et « Aperçu de modification » (75 $).
    const input = screen.getByLabelText("Nouveau plafond en USD");
    await user.type(input, "75");

    const previewBlock = await screen.findByTestId("budget-preview-limit");
    expect(previewBlock).toHaveTextContent(/Aperçu de modification/i);
    expect(previewBlock).toHaveTextContent(/75,00/);
    expect(screen.getByTestId("budget-current-limit")).toHaveTextContent(/42,00/);
    expect(chart).toHaveTextContent(/Aperçu de modification/i);
  });

  it("R2-V1-AUI-1014: BudgetAllocationChart affiche « versions de politique lues » et « Indisponible / partiel » au lieu de 0 en cas de lecture incomplète", () => {
    const { rerender } = render(
      <BudgetAllocationChart
        currentLimitMicros={25_000_000}
        modelPolicyCount={3}
        policyReadState="complete"
      />,
    );

    const chart = screen.getByTestId("budget-allocation-chart");
    expect(chart).toHaveTextContent("3 versions de politique lues");
    expect(chart).not.toHaveTextContent(/politiques actives/i);

    rerender(
      <BudgetAllocationChart
        currentLimitMicros={25_000_000}
        modelPolicyCount={null}
        policyReadState="error"
      />,
    );
    expect(screen.getByTestId("budget-policy-pill-unavailable")).toHaveTextContent(
      /Indisponible \/ partiel/i,
    );
    expect(chart).not.toHaveTextContent(/0 politique/i);
  });

  it("R2-V1-AUI-0728: ProviderProfilesPanel exclut les profils suspended d’activeProfiles et les affiche dans une catégorie Suspendus dédiée", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: "00000000-0000-4000-8000-000000000711",
              profile_version: 1,
              profile_version_ref: "00000000-0000-4000-8000-000000000711@1",
              provider_kind: "ollama",
              model: "qwen2.5:14b",
              data_locality: "local_only",
              placement_class: "local_loopback",
              qualification: "qualified",
              subject_status: "active",
            },
            {
              profile_id: "00000000-0000-4000-8000-000000000712",
              profile_version: 1,
              profile_version_ref: "00000000-0000-4000-8000-000000000712@1",
              provider_kind: "openai",
              model: "gpt-4.1-mini",
              data_locality: "approved_remote",
              placement_class: "external_cloud",
              qualification: "qualified",
              subject_status: "suspended",
            },
          ],
          next_after_profile_id: null,
        }),
        ReadSettings: okQuery({ revision: 1 }),
        GetDaemonStatus: okQuery({ authority_generation: AUTH_GEN }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );

    const activeList = await screen.findByRole("list", { name: "Profils configurés" });
    expect(within(activeList).getByText(/qwen2\.5:14b/)).toBeVisible();
    expect(within(activeList).queryByText(/gpt-4\.1-mini/)).toBeNull();

    // Le profil suspendu est présenté dans la section « Suspendus » dédiée et exclu des agrégats actifs.
    const suspendedSection = await screen.findByTestId("provider-suspended-profiles");
    expect(suspendedSection).toHaveTextContent(/Suspendus \(1\)/i);
    expect(suspendedSection).toHaveTextContent(/gpt-4\.1-mini/);

    const fleetChart = screen.getByTestId("provider-fleet-chart");
    expect(fleetChart).toHaveTextContent("1 / 1");
  });

  it("R2-V1-AUI-0709: ProviderFleetChart indique explicitement « sur X profils vérifiés » au lieu de compter les profils non vérifiés comme À qualifier", () => {
    const profiles = [
      makeProfileRow({
        id: "00000000-0000-4000-8000-000000000721",
        qualification: "required",
      }),
      makeProfileRow({
        id: "00000000-0000-4000-8000-000000000722",
        qualification: "required",
      }),
      makeProfileRow({
        id: "00000000-0000-4000-8000-000000000723",
        qualification: "required",
      }),
      makeProfileRow({
        id: "00000000-0000-4000-8000-000000000724",
        qualification: "required",
      }),
    ];

    // Seuls 2 profils sur 4 ont été vérifiés (1 prêt, 1 à qualifier, 2 non vérifiés).
    const firstRef = profiles[0]?.reference ?? "";
    const secondRef = profiles[1]?.reference ?? "";
    const qualifiedRefs = new Set([firstRef]);
    const checkedRefs = new Set([firstRef, secondRef]);

    render(
      <ProviderFleetChart
        profiles={profiles}
        qualifiedReferences={qualifiedRefs}
        checkedReferences={checkedRefs}
      />,
    );

    const chart = screen.getByTestId("provider-fleet-chart");
    expect(chart).toHaveTextContent(/sur 2 profils vérifiés/i);
    expect(chart).toHaveTextContent("Prêts : 1");
    expect(chart).toHaveTextContent("À qualifier : 1");
    expect(chart).toHaveTextContent("Non vérifiés : 2");
  });

  it("R2-V1-AUI-0738: AiLogicAssistModal intègre le chargement et l’erreur d’enterpriseCatalog avec bouton de relance avant d’annoncer une absence de modèle", async () => {
    const user = userEvent.setup();
    let rejectFetch!: (reason?: unknown) => void;
    let fetchCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFetch = reject;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              source: "aifm_gateway",
              fetched_at: "2026-12-29T18:00:00Z",
              policy_locked: true,
              default_model_id: "astra-6.3",
              models: [
                {
                  id: "astra-6.3",
                  display_name: "Astra 6.3 Entreprise",
                  provider: "aifm",
                  capabilities: ["tools"],
                  status: "active",
                  is_default: true,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );

    const pw = makePersistentWorkspace();
    const runtime = makeRuntime({
      runtimeMode: "web",
      remoteSession: makeAuthStatus({ persistent_workspace: pw }),
      persistentWorkspace: pw,
      allowLocalApiKeys: false,
    });
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={runtime}>
        <AiLogicAssistModal
          isOpen
          onClose={vi.fn()}
          transport={transport}
          projectId={null}
          domain="workflow"
          errorSummary="Champ budget manquant"
          currentValue="{}"
        />
      </RuntimeContext.Provider>,
    );

    // Pendant le chargement du catalogue entreprise : doit indiquer la vérification en cours, jamais « Aucun modèle ».
    expect(
      await screen.findByText(/Vérification des modèles disponibles en cours…/i),
    ).toBeVisible();
    expect(screen.queryByText(/Aucun modèle/i)).toBeNull();

    // En cas d'échec réseau du catalogue entreprise : afficher l'erreur et le bouton de relance explicite.
    await act(async () => {
      rejectFetch(new Error("Passerelle modèles indisponible"));
      await Promise.resolve();
    });
    expect(await screen.findByText(/Impossible de lire l’inventaire des modèles/i)).toBeVisible();
    const retryBtn = screen.getByRole("button", { name: /Réessayer la lecture/i });
    expect(retryBtn).toBeVisible();

    // Cliquer sur Réessayer relance fetchDynamicModels et rend le modèle entreprise prêt.
    await user.click(retryBtn);
    expect(await screen.findByText(/Modèle autorisé prêt : Astra 6\.3 Entreprise/i)).toBeVisible();
  });

  it("R2-V1-AUI-1066: OverviewResume affiche le nom métier workflow_name et la date formatée updated_at_ms dans le raccourci de reprise", async () => {
    const updatedMs = Date.UTC(2026, 11, 28, 16, 45, 0);
    const transport = new FixtureTransport({
      queries: {
        ListMissions: okQuery([]),
        ListRuns: okQuery({
          items: [
            {
              run_id: RUN_A,
              workflow_version_id: "wf.opaque.v99:1",
              workflow_name: "Audit conformité RGPD",
              state: "running",
              revision: 4,
              updated_at_ms: updatedMs,
            },
          ],
          next_cursor: null,
        }),
      },
    });

    render(
      <OverviewResume
        transport={transport}
        projectId={PROJ_A}
        projectName="Atlas"
        enabled
        attempt={0}
        onOpenTarget={vi.fn()}
      />,
    );

    const resumeBtn = await screen.findByRole("button", {
      name: /Audit conformité RGPD/i,
    });
    expect(resumeBtn).toBeVisible();
    expect(resumeBtn).not.toHaveTextContent("wf.opaque.v99:1");

    const timeEl = resumeBtn.querySelector("time");
    expect(timeEl).not.toBeNull();
    expect(timeEl?.getAttribute("dateTime")).toBe(new Date(updatedMs).toISOString());
    expect(timeEl?.textContent ?? "").toMatch(/28\/12/);
  });
});
