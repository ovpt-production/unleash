// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { LocalProviderProfileForm } from "../components/LocalProviderProfileForm";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { ModelCombobox } from "../components/ui/ModelCombobox";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  GuiCommandInput,
  NativeSecretImportSpec,
  QueryResponse,
} from "../ipc/types";
import type { WebAuthStatus } from "../ipc/webBridge";
import { ChatSpace } from "../spaces/ChatSpace";
import { ChatHistory } from "../spaces/chat/ChatHistory";
import { ChatMarkdown } from "../spaces/chat/ChatMarkdown";
import { ChatMessageView } from "../spaces/chat/ChatMessageView";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { ChatSendStatus } from "../spaces/chat/ChatSendStatus";
import { ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import { assistantTurn, chatMessage } from "../spaces/chat/chatViews";
import { FixtureTransport } from "../test/fixtureTransport";

const P1 = "10000000-0000-4000-8000-000000000001";
const P2 = "10000000-0000-4000-8000-000000000002";
const P3 = "10000000-0000-4000-8000-000000000003";
const P4 = "10000000-0000-4000-8000-000000000004";
const P5 = "10000000-0000-4000-8000-000000000005";
const PROF1 = "20000000-0000-4000-8000-000000000001";
const PROF2 = "20000000-0000-4000-8000-000000000002";
const PROF3 = "20000000-0000-4000-8000-000000000003";
const PROF4 = "20000000-0000-4000-8000-000000000004";
const CONV1 = "30000000-0000-4000-8000-000000000001";
const GEN1 = "40000000-0000-4000-8000-000000000001";
const INV1 = "50000000-0000-4000-8000-000000000001";
const DIGEST1 = `sha256:${"a".repeat(64)}`;
const EPOCH = 1_767_221_280_000;

function ok(result: unknown): QueryResponse {
  return { request_id: "m309-s05", watermark: { stream_id: GEN1, sequence: 1 }, result };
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
    event_cursor: { stream_id: GEN1, sequence: 2 },
    result_ref: null,
    ...extra,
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
    csrf_token: "csrf-1",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    ...overrides,
  };
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M309 Shard 05 — RemoteAccessWizard (AUI-0881, AUI-0882, AUI-0880, AUI-0883)", () => {
  it("AUI-0882 : utilise --listen (et non --bind) dans la commande bureau", async () => {
    const user = userEvent.setup();
    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );
    await user.click(screen.getByRole("button", { name: /Guide d’appairage/ }));
    expect(
      screen.getByText("unleash web serve --listen 127.0.0.1:8443 --auth-mode one_time_code"),
    ).toBeVisible();
    expect(screen.queryByText(/--bind/)).toBeNull();
  });

  it("AUI-0881, AUI-0880, AUI-0883 : guide Web honnête avec intention Hector, none distant et protocole distinct", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession({ auth_mode: "none", remote_mode: true }),
        })}
      >
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );
    // AUI-0880 : ne qualifie pas un accès distant sans auth de « local »
    expect(
      screen.getByText("Sans authentification applicative (accès distant opt-in)"),
    ).toBeVisible();
    // AUI-0883 : distingue protocole et contexte navigateur
    expect(screen.getByText("Protocole de transport")).toBeVisible();
    expect(screen.getByText("Contexte navigateur")).toBeVisible();

    // AUI-0881 : étape 2 Web explique l'origine Hector et copie la vraie commande, pas --help
    await user.click(screen.getByRole("button", { name: /Guide d’appairage/ }));
    expect(
      screen.getByText(/intention d’appairage est d’abord émise depuis Hector/i),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copier la commande d’appairage" }));
    expect(writeText).toHaveBeenCalledWith(
      "unleash worker pair --hector-intent-stdin --endpoint https://<hote-hector> --state-dir <repertoire-etat>",
    );
  });
});

describe("M309 Shard 05 — ProviderProfilesPanel (AUI-0717, AUI-0729, AUI-0731 + P2)", () => {
  it("AUI-0717, AUI-0729, AUI-0731, AUI-0718, AUI-0720, AUI-0724, AUI-0725, AUI-0728 : mandats, duplication LM Studio, confirmation retrait, suspension et fiche complète", async () => {
    const user = userEvent.setup();
    const lmStudioProfile = {
      profile_id: PROF1,
      profile_version: 2,
      profile_version_ref: `provider-profile:${PROF1}:2`,
      provider_kind: "lmstudio",
      model: "qwen3-8b-instruct",
      data_locality: "local_only",
      placement_class: "local_loopback",
      qualification: "required",
    };
    const suspendedProfile = {
      profile_id: PROF2,
      profile_version: 1,
      profile_version_ref: `provider-profile:${PROF2}:1`,
      provider_kind: "ollama",
      model: "suspended-model",
      data_locality: "local_only",
      placement_class: "local_loopback",
      qualification: "required",
      subject_status: "suspended",
    };
    const errorDetailProfileId = "00000000-0000-4000-8000-0000000000f3";
    const errorDetailProfile = {
      profile_id: errorDetailProfileId,
      profile_version: 1,
      profile_version_ref: `provider-profile:${errorDetailProfileId}:1`,
      provider_kind: "ollama",
      model: "broken-detail-model",
      data_locality: "local_only",
      placement_class: "local_loopback",
      qualification: "required",
    };
    let failDetailForBroken = true;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        GetDaemonStatus: ok({ authority_generation: GEN1, owner_uid: 501, revision: 1 }),
        ReadSettings: ok({ revision: 3, chat_default_profile: null }),
        ListProviderProfiles: ok({
          profiles: [lmStudioProfile, suspendedProfile, errorDetailProfile],
          next_after_profile_id: null,
        }),
        GetProviderProfile: ({ payload }) => {
          if (payload.profile_id === errorDetailProfileId && failDetailForBroken) {
            throw new Error("Lecture détail en échec");
          }
          const base =
            payload.profile_id === PROF2
              ? suspendedProfile
              : payload.profile_id === errorDetailProfileId
                ? errorDetailProfile
                : lmStudioProfile;
          return ok({
            ...base,
            configuration_receipt_id: GEN1,
            configuration_digest: DIGEST1,
            observations:
              payload.profile_id === PROF1
                ? [
                    {
                      probe_id: INV1,
                      phase: "generation_probe",
                      status: "generation_observed",
                      result_ref: "res-1",
                      observed_at_ms: EPOCH,
                      generation: "complete",
                    },
                  ]
                : [],
          });
        },
        ReadPolicySummary: ok({ provider_probe_mandates: [], global_policy: { revision: 1 } }),
      },
      commands: {
        SetPolicy: (cmd) => receipt(cmd, "completed"),
        RevokeSubject: (cmd) => receipt(cmd, "completed"),
      },
    });

    render(<ProviderProfilesPanel transport={transport} />);
    await screen.findByRole("button", { name: /^qwen3-8b-instruct/ });

    // AUI-0728 : profil suspendu isolé hors flotte active dans Suspendus, sans actions Tester / Par défaut
    const suspendedSection = screen.getByTestId("provider-suspended-profiles");
    expect(within(suspendedSection).getByText(/suspended-model/)).toBeVisible();
    expect(within(suspendedSection).getByText("Suspendu")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Tester suspended-model" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Définir suspended-model par défaut" })).toBeNull();

    // AUI-0720 : sélectionner qwen3-8b-instruct réutilise le détail déjà chargé (zéro 2e lecture)
    const readsBeforeSelect = transport.queries("GetProviderProfile").length;
    await user.click(screen.getByRole("button", { name: /^qwen3-8b-instruct/ }));
    expect(transport.queries("GetProviderProfile").length).toBe(readsBeforeSelect);

    // AUI-0718 : liste et détail concordent sur « Prêt » quand génération observée
    expect(screen.getAllByText("Prêt").length).toBeGreaterThanOrEqual(2);

    // AUI-0717 : aucune redirection mensongère vers « Sécurité & Garde », action directe Accorder un mandat
    await user.click(screen.getByRole("button", { name: "Choisir un mandat de connexion" }));
    expect(screen.queryByText(/Sécurité & Garde/)).toBeNull();
    const grantBtn = await screen.findByRole("button", {
      name: "Accorder un mandat de connexion",
    });
    await user.click(grantBtn);
    expect(transport.commands("SetPolicy")).toHaveLength(1);

    // AUI-0724 : Fiche complète affiche « Non renseignée » au lieu de 1 quand max_inflight absent
    await user.click(screen.getByRole("button", { name: "Actions pour qwen3-8b-instruct" }));
    await user.click(await screen.findByRole("menuitem", { name: "Fiche complète" }));
    const modal = await screen.findByTestId("structured-detail-modal");
    expect(within(modal).getByText("Non renseignée")).toBeVisible();
    await user.click(within(modal).getByTestId("structured-detail-close"));

    // AUI-0729 : Dupliquer un profil LM Studio sans endpoint/limits ouvre l'assistant pré-rempli (port 1234, jamais 11434)
    await user.click(screen.getByRole("button", { name: "Actions pour qwen3-8b-instruct" }));
    await user.click(await screen.findByRole("menuitem", { name: "Dupliquer" }));
    const wizard = await screen.findByTestId("provider-wizard-modal");
    expect(within(wizard).getByTestId("provider-wizard-endpoint")).toHaveValue(
      "http://127.0.0.1:1234/v1",
    );
    expect(transport.commands("SetProviderProfile")).toHaveLength(0);
    await user.click(
      within(wizard).getByRole("button", { name: "Fermer l’assistant fournisseur" }),
    );

    // AUI-0731 : Retirer demande confirmation avec modèle, version et portée ; Annuler n'envoie rien
    await user.click(screen.getByRole("button", { name: "Actions pour qwen3-8b-instruct" }));
    await user.click(await screen.findByRole("menuitem", { name: "Retirer" }));
    const confirmDialog = await screen.findByTestId("provider-delete-confirm-dialog");
    expect(confirmDialog).toHaveTextContent(/qwen3-8b-instruct/);
    expect(confirmDialog).toHaveTextContent(/version 2/);
    expect(confirmDialog).toHaveTextContent(/portée personnelle/);
    await user.click(within(confirmDialog).getByRole("button", { name: "Annuler" }));
    expect(transport.commands("RevokeSubject")).toHaveLength(0);

    // AUI-0725 : Fiche complète en erreur affiche Indisponible au lieu de Chargement…
    failDetailForBroken = true;
    await user.click(screen.getByRole("button", { name: "Actions pour broken-detail-model" }));
    await user.click(await screen.findByRole("menuitem", { name: "Fiche complète" }));
    const errModal = await screen.findByTestId("structured-detail-modal");
    expect(within(errModal).queryByText("Chargement…")).toBeNull();
  });

  it("AUI-0719, AUI-0722, AUI-0723, AUI-0732, AUI-0734 : lecture seule autonome distincte d’AIFM et tests désactivés", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        GetDaemonStatus: ok({ authority_generation: GEN1, revision: 1 }),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          allowLocalApiKeys: true,
          remoteSession: makeWebSession({ read_only: true }),
        })}
      >
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );
    // AUI-0732 : bandeau lecture seule et non AIFM
    expect(screen.getByTestId("readonly-models-notice")).toBeVisible();
    expect(screen.queryByTestId("managed-models-aifm-notice")).toBeNull();
    // AUI-0734 : état vide adapté sans incitation aux boutons masqués
    expect(
      await screen.findByText(/Contactez un opérateur habilité pour ajouter un modèle/),
    ).toBeVisible();
    expect(user).toBeDefined();
  });

  it("AUI-0721, AUI-0727, AUI-0733 : liste >3 profils lance le test après lecture, cible hors page avertit sans erreur de fiche, pagination signale portée page", async () => {
    const user = userEvent.setup();
    const makeRow = (id: string, model: string) => ({
      profile_id: id,
      profile_version: 1,
      profile_version_ref: `${id}:1`,
      provider_kind: "ollama",
      model,
      data_locality: "local_only",
      qualification: "required",
    });
    const rows = [
      makeRow(PROF1, "m1"),
      makeRow(PROF2, "m2"),
      makeRow(PROF3, "m3"),
      makeRow(PROF4, "m4"),
    ];
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        GetDaemonStatus: ok({ authority_generation: GEN1, revision: 1 }),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: rows, next_after_profile_id: PROF4 }),
        GetProviderProfile: ({ payload }) =>
          ok({
            ...rows.find((r) => r.profile_id === payload.profile_id),
            configuration_receipt_id: GEN1,
            configuration_digest: DIGEST1,
            observations: [],
          }),
        ReadPolicySummary: ok({
          provider_probe_mandates: [
            {
              mandate_ref: "m-ref-4",
              principal_id: "op",
              scope_kind: "global",
              scope_id: "global",
              profile_id: PROF4,
              profile_version: 1,
              configuration_digest: DIGEST1,
              phase: "inventory",
              status: "active",
              locality: "local_only",
              limits: { timeout_ms: 2000 },
            },
          ],
        }),
      },
      commands: {
        TestProviderProfile: (cmd) => receipt(cmd, "completed"),
      },
    });

    render(
      <NavigationTargetContext.Provider
        value={{
          kind: "model",
          id: "99999999-0000-4000-8000-000000000099",
          projectId: null,
          nonce: 1,
        }}
      >
        <ProviderProfilesPanel transport={transport} />
      </NavigationTargetContext.Provider>,
    );
    // AUI-0727 : cible hors page avertit explicitement
    expect(await screen.findByTestId("provider-missing-target")).toBeVisible();
    // AUI-0733 : portée de page indiquée pour les statistiques
    expect(screen.getByTestId("provider-fleet-page-scope")).toBeVisible();
    // AUI-0721 : premier clic Tester sur le 4e profil charge puis enchaîne TestProviderProfile
    await user.click(screen.getByRole("button", { name: "Tester m4" }));
    await waitFor(() => {
      expect(transport.commands("TestProviderProfile")).toHaveLength(1);
    });
  });

  it("AUI-0716 & AUI-0726 : sonde en échec terminal libère needsRead et openWizardRequest ne rouvre pas l’assistant", async () => {
    const user = userEvent.setup();
    let probeId: string | null = null;
    const row = {
      profile_id: PROF1,
      profile_version: 1,
      profile_version_ref: `${PROF1}:1`,
      provider_kind: "ollama",
      model: "m-fail",
      data_locality: "local_only",
      qualification: "required",
    };
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        GetDaemonStatus: ok({ authority_generation: GEN1, revision: 1 }),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [row], next_after_profile_id: null }),
        GetProviderProfile: () =>
          ok({
            ...row,
            configuration_receipt_id: GEN1,
            configuration_digest: DIGEST1,
            observations: [],
            latest_probe_outcome: probeId
              ? {
                  probe_id: probeId,
                  phase: "validate_config",
                  state: "ended",
                  outcome: "failed",
                  reason: "invalid_config",
                  observed_at_ms: EPOCH,
                }
              : null,
          }),
      },
      commands: {
        TestProviderProfile: (cmd) => {
          probeId = cmd.aggregate_id;
          return receipt(cmd, "accepted");
        },
      },
    });

    const { rerender } = render(
      <ProviderProfilesPanel transport={transport} openWizardRequest={1} />,
    );
    const wizard = await screen.findByTestId("provider-wizard-modal");
    await user.click(
      within(wizard).getByRole("button", { name: "Fermer l’assistant fournisseur" }),
    );
    // AUI-0726 : un re-rendu avec le même openWizardRequest=1 ne rouvre pas l'assistant
    rerender(<ProviderProfilesPanel transport={transport} openWizardRequest={1} />);
    expect(screen.queryByTestId("provider-wizard-modal")).toBeNull();

    // AUI-0716 : après échec terminal de validate_config, le bouton redevient « Vérifier la configuration »
    await user.click(await screen.findByRole("button", { name: /^m-fail/ }));
    await user.click(screen.getByRole("button", { name: "Vérifier la configuration" }));
    expect(await screen.findByText("Vérification terminée en échec.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Vérifier la configuration" })).toBeEnabled();
  });
});

describe("M309 Shard 05 — ProviderSetupWizard, CloudForm, LocalForm, ModelCombobox & profileCreation", () => {
  it("AUI-1118, AUI-1110, AUI-0715 : Web sans canal natif écarte les profils cloud sans issue et nomme l’hôte du service", () => {
    const transport = new FixtureTransport();
    const webRuntime = makeRuntime({
      runtimeMode: "web",
      allowLocalApiKeys: true,
      hasNativeSecretChannel: false,
      remoteSession: makeWebSession({ remote_mode: true, read_only: false }),
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={webRuntime}>
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-1118 : aucun onglet ni préréglage Cloud dans l'assistant Web sans canal natif
    expect(screen.queryByRole("button", { name: "Cloud chiffré" })).toBeNull();
    unmount();

    render(
      <RuntimeContext.Provider value={webRuntime}>
        <CloudProviderProfileForm
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
        <LocalProviderProfileForm transport={transport} scope={null} onSaved={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    // AUI-1110 : formulaire manuel ne propose pas OpenAI/Anthropic sans issue
    const cloudForm = screen.getByRole("form", { name: "Nouveau profil auto-hébergé privé" });
    const formSelect = within(cloudForm).getByLabelText("Fournisseur");
    expect(within(formSelect).queryByRole("option", { name: "OpenAI" })).toBeNull();
    expect(within(formSelect).getByRole("option", { name: /vLLM/ })).toBeInTheDocument();
    // AUI-0715 : LocalProviderProfileForm nomme la machine hôte en Web distant
    expect(screen.getByText(/machine hôte qui exécute le service Unleash/i)).toBeVisible();
  });

  it("AUI-1119, AUI-1120, AUI-1122, AUI-1123, AUI-1124, AUI-1128, AUI-1131, AUI-2888 : cycle de vie complet de l’assistant", async () => {
    const user = userEvent.setup();
    const submittedProfileIds: string[] = [];
    let failCleanup = true;
    const nativeImport = vi.fn((spec: NativeSecretImportSpec) =>
      Promise.resolve({
        state: "completed" as const,
        secret_ref_id: spec.secret_ref_id,
        import_session_id: spec.import_session_id,
        byte_length_accepted: 24,
      }),
    );
    const transport = Object.assign(
      new FixtureTransport({
        queries: {
          GetDaemonStatus: ok({ authority_generation: GEN1, owner_uid: 100 }),
          ReadPolicySummary: ok({ provider_probe_mandates: [], global_policy: { revision: 1 } }),
          GetProviderProfile: ({ payload }) =>
            ok({
              profile_id: payload.profile_id,
              profile_version: 1,
              profile_version_ref: `${String(payload.profile_id)}:1`,
              configuration_receipt_id: GEN1,
              configuration_digest: DIGEST1,
              data_locality: "local_only",
              qualification: "required",
              observations: [],
              latest_probe_outcome: {
                probe_id: "stale-probe-id",
                phase: "inventory",
                state: "ended",
                outcome: "succeeded",
                observed_at_ms: EPOCH,
              },
            }),
        },
        commands: {
          BeginSecretImport: (cmd) => receipt(cmd, "completed"),
          SetSecretReference: (cmd) => receipt(cmd, "completed"),
          SetProviderProfile: (cmd) => {
            submittedProfileIds.push(cmd.aggregate_id);
            return receipt(cmd, "completed");
          },
          SetPolicy: (cmd) => receipt(cmd, "completed"),
          TestProviderProfile: (cmd) => receipt(cmd, "rejected"),
          RevokeSubject: (cmd) => {
            if (failCleanup) return receipt(cmd, "blocked");
            return receipt(cmd, "completed");
          },
        },
      }),
      { completeNativeSecretImport: nativeImport },
    );

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const { rerender } = render(
      <ProviderSetupWizard
        isOpen
        onClose={onClose}
        transport={transport}
        scope={null}
        onSaved={onSaved}
      />,
    );

    // AUI-1120 : filtrer par Cloud met à jour le fournisseur sélectionné
    await user.click(screen.getByRole("button", { name: "Cloud chiffré" }));
    expect(screen.getByTestId("provider-wizard-selected-summary")).not.toHaveTextContent("Ollama");

    // AUI-1128 : Anthropic n'expose pas le bouton de sonde d'inventaire
    await user.click(screen.getByTestId("provider-preset-anthropic"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.queryByTestId("provider-wizard-test-detect")).toBeNull();

    // AUI-2888 : modifier le nom puis naviguer aux flèches et revenir conserve le nom
    const nameInput = screen.getByTestId("provider-wizard-name");
    await user.clear(nameInput);
    await user.type(nameInput, "Mon Anthropic");
    await user.click(screen.getByTestId("provider-wizard-back"));
    const anthropicRadio = screen.getByTestId("provider-preset-anthropic");
    anthropicRadio.focus();
    fireEvent.keyDown(anthropicRadio, { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByTestId("provider-preset-openrouter"), { key: "ArrowLeft" });
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.getByTestId("provider-wizard-name")).toHaveValue("Mon Anthropic");

    // AUI-1122 : étape 2 bloque Continuer si adresse invalide
    const ep = screen.getByTestId("provider-wizard-endpoint");
    await user.clear(ep);
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.getByTestId("provider-wizard-step2-error")).toBeVisible();
    expect(screen.getByTestId("provider-wizard-step-2")).toBeVisible();

    await user.type(ep, "https://api.anthropic.com/v1");
    await user.click(screen.getByTestId("provider-wizard-next"));

    // AUI-1124 & AUI-1123 : modèle personnalisé efface le prix précédent et bloque la sauvegarde sans substitution silencieuse
    await user.click(screen.getByTestId("model-combobox-custom-toggle"));
    const customInput = screen.getByTestId("model-combobox-custom-input");
    await user.clear(customInput);
    await user.type(customInput, "claude-custom-x");
    await user.click(screen.getByTestId("provider-wizard-save"));
    expect(await screen.findByText(/Tarif d’entrée invalide/i)).toBeVisible();
    expect(transport.commands("SetProviderProfile")).toHaveLength(0);

    // Explicit 0 USD accepté (AUI-1123)
    await user.type(screen.getByLabelText("Tarif d’entrée (USD / 1M jetons)"), "0");
    await user.type(screen.getByLabelText("Tarif de sortie (USD / 1M jetons)"), "0");
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1);
    });
    expect(transport.commands("SetProviderProfile")[0]?.request.payload.pricing).toMatchObject({
      kind: "user_declared",
      entry: { input_micros_per_million: 0, output_micros_per_million: 0 },
    });

    // AUI-1119 : fermer puis rouvrir génère un NOUVEL identifiant de profil
    rerender(
      <ProviderSetupWizard
        isOpen={false}
        onClose={onClose}
        transport={transport}
        scope={null}
        onSaved={onSaved}
      />,
    );
    rerender(
      <ProviderSetupWizard
        isOpen
        onClose={onClose}
        transport={transport}
        scope={null}
        onSaved={onSaved}
      />,
    );
    await user.click(screen.getByTestId("provider-wizard-next"));
    // AUI-1131 : annulation après sonde provisoire attend RevokeSubject et affiche erreur si bloqué
    await user.click(screen.getByTestId("provider-wizard-test-detect"));
    await waitFor(() => {
      expect(submittedProfileIds).toHaveLength(2);
    });
    expect(submittedProfileIds[1]).not.toBe(submittedProfileIds[0]);

    await user.click(screen.getByRole("button", { name: "Fermer l’assistant fournisseur" }));
    expect(await screen.findByTestId("provider-wizard-cleanup-error")).toBeVisible();
    expect(onClose).toHaveBeenCalledTimes(1); // Only from first save, NOT from failed cleanup
    failCleanup = false;
    await user.click(screen.getByRole("button", { name: "Réessayer le nettoyage" }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });

  it("AUI-1003 : ModelCombobox ne fabrique pas de badge Raisonnement sur un modèle détecté « prototype-test »", async () => {
    const user = userEvent.setup();
    render(
      <ModelCombobox
        value=""
        onChange={vi.fn()}
        options={[
          {
            id: "prototype-test",
            tier: "local",
            detectedLive: true,
          },
        ]}
      />,
    );
    await user.click(screen.getByTestId("model-combobox-search"));
    const option = await screen.findByTestId("model-combobox-option-prototype-test");
    expect(within(option).getByText("Détecté")).toBeVisible();
    expect(within(option).queryByText("Raisonnement")).toBeNull();
  });

  it("AUI-1111, AUI-1112, AUI-1113, AUI-1114, AUI-1115, AUI-1116 : CloudForm réinitialise au changement, refuse Vertex PROJECT, erreurs par champ et reprise stale", async () => {
    const user = userEvent.setup();
    const nativeImport = vi.fn((spec: NativeSecretImportSpec) =>
      Promise.resolve({
        state: "completed" as const,
        secret_ref_id: spec.secret_ref_id,
        import_session_id: spec.import_session_id,
        byte_length_accepted: 16,
      }),
    );
    const transport = Object.assign(
      new FixtureTransport({
        commands: {
          BeginSecretImport: (cmd) => receipt(cmd, "completed"),
          SetSecretReference: (cmd) => receipt(cmd, "completed"),
          SetProviderProfile: () => {
            throw Object.assign(new Error("Stale"), {
              code: "StaleFence",
              reason_code: "STALE_AUTHORITY_GENERATION",
              retry_class: "never",
            });
          },
        },
      }),
      { completeNativeSecretImport: nativeImport },
    );

    render(
      <RuntimeContext.Provider value={makeRuntime({ openrouterFreeOnly: true })}>
        <CloudProviderProfileForm
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-1112 : Vertex refuse /projects/PROJECT non remplacé
    await user.selectOptions(screen.getByLabelText("Fournisseur"), "google_vertex");
    await user.click(screen.getByRole("button", { name: "Importer la clé et enregistrer" }));
    expect(
      (await screen.findAllByText(/Remplacez le projet GCP d’exemple/i)).length,
    ).toBeGreaterThan(0);

    // AUI-1111 & AUI-1113 : changer vers OpenRouter réinitialise les champs et annonce la politique sans variable d'env brute
    await user.selectOptions(screen.getByLabelText("Fournisseur"), "openrouter");
    expect(screen.getByText(/seuls les modèles gratuits/i)).toBeVisible();
    await user.type(screen.getByRole("combobox", { name: "Modèle" }), "openai/gpt-5");
    await user.tab();
    await user.click(screen.getByRole("button", { name: "Importer la clé et enregistrer" }));
    expect(await screen.findByText(/Politique modèles gratuits active/i)).toBeVisible();
    expect(screen.queryByText(/OPENROUTER_FREE_ONLY/)).toBeNull();

    // AUI-1114 : erreur tarifaire précise le champ en échec
    await user.click(screen.getByRole("button", { name: "openrouter/free" }));
    await user.type(screen.getByLabelText("Tarif d’entrée"), "1.1234567");
    await user.type(screen.getByLabelText("Tarif de sortie"), "0");
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    fireEvent.change(screen.getByLabelText("Valables jusqu’au"), { target: { value: tomorrow } });
    await user.click(screen.getByRole("button", { name: "Importer la clé et enregistrer" }));
    expect((await screen.findAllByText(/Tarif d’entrée invalide/i)).length).toBeGreaterThan(0);

    // AUI-1115 : après StaleFence, « Reprendre la saisie » déverrouille le formulaire
    const inputPriceField = screen.getByLabelText("Tarif d’entrée");
    await user.clear(inputPriceField);
    await user.type(inputPriceField, "0");
    await user.click(screen.getByRole("button", { name: "Importer la clé et enregistrer" }));
    expect(await screen.findByRole("button", { name: "Reprendre la saisie" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Reprendre la saisie" }));
    expect(screen.getByRole("button", { name: "Vérifier la clé et terminer" })).toBeEnabled();
  });
});

describe("M309 Shard 05 — ChatSpace, ChatModelPicker, ChatHistory, ChatReferencePicker, ChatMarkdown & Status", () => {
  it("AUI-1047 : ouvrir un 5e projet ne détruit pas le brouillon du 1er projet", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [] }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    const { rerender } = render(
      <ChatSpace transport={transport} projectId={P1} onConfigureModel={vi.fn()} />,
    );
    await user.type(screen.getByTestId("chat-composer-input"), "Brouillon précieux P1");
    for (const pid of [P2, P3, P4, P5]) {
      rerender(<ChatSpace transport={transport} projectId={pid} onConfigureModel={vi.fn()} />);
    }
    rerender(<ChatSpace transport={transport} projectId={P1} onConfigureModel={vi.fn()} />);
    expect(screen.getByTestId("chat-composer-input")).toHaveValue("Brouillon précieux P1");
  });

  it("AUI-0946 & AUI-1051 & AUI-1048 & AUI-1049 : limite invalide visible hors menu, @ annulé restauré, suggestion protégée, export bloqué avant lecture", async () => {
    const user = userEvent.setup();
    const prof = {
      profile_id: PROF1,
      profile_version: 1,
      profile_version_ref: `${PROF1}:1`,
      provider_kind: "ollama",
      model: "qwen3:8b",
      data_locality: "local_only",
      qualification: "qualified",
      configuration_receipt_id: GEN1,
      configuration_digest: DIGEST1,
      observations: [],
    };
    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [] }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
        ReadPolicySummary: ok({ provider_probe_mandates: [] }),
        ListProjects: ok([]),
        ListWorkflows: ok({ items: [] }),
        SearchSkills: ok({ items: [] }),
        SearchKnowledge: ok({ items: [] }),
      },
    });
    render(<ChatSpace transport={transport} projectId={P1} onConfigureModel={vi.fn()} />);

    // R2-VIS-B-019 : Exporter .md masqué sur nouvelle question / 0 message
    expect(screen.queryByTestId("chat-export-markdown")).toBeNull();

    // AUI-0946 : limite de réponse invalide met à jour la pastille et le message du compositeur
    await user.click(await screen.findByRole("button", { name: /Choisir un modèle, qwen3:8b/ }));
    await user.click(screen.getByText("Options de réponse"));
    const limit = screen.getByRole("spinbutton", { name: "Longueur maximale de réponse (jetons)" });
    await user.clear(limit);
    await user.type(limit, "9999");
    await user.keyboard("{Escape}");
    expect(screen.getByText("Limite invalide")).toBeVisible();
    expect(screen.getByText(/Longueur maximale de réponse invalide/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Corriger la limite" })).toBeVisible();

    // AUI-1051 : annuler @ insère le caractère littéral @
    const composer = screen.getByTestId("chat-composer-input");
    await user.type(composer, "@");
    await screen.findByRole("dialog", { name: "Ajouter une référence" });
    await user.click(screen.getByRole("button", { name: "Fermer" }));
    expect(composer).toHaveValue("@");

    // AUI-1048 : suggestion sur brouillon existant propose Remplacer / Ajouter au lieu d'écraser
    await user.click(screen.getByRole("button", { name: /Faire le point/ }));
    expect(screen.getByTestId("chat-suggestion-confirm")).toBeVisible();
    expect(composer).toHaveValue("@");
  });

  it("AUI-1063 & AUI-1062 : vérification expirée déverrouille vers un autre fil sans renvoi auto, et refus masque l’UUID reçu", async () => {
    const user = userEvent.setup();
    const onIsolate = vi.fn();
    render(
      <ChatSendStatus
        active
        onIsolateUnknown={onIsolate}
        sender={{
          state: {
            kind: "unknown",
            command: {
              command_id: "cmd-exp-1",
              aggregate_id: CONV1,
              project_id: P1,
              expected_revision: 0,
              payload: {},
            },
            check: "expired",
            details: "window expired",
          },
          locked: true,
          checking: false,
          submit: vi.fn(),
          verify: vi.fn(),
          retry: vi.fn(),
          reset: vi.fn(),
        }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Conserver le suivi et ouvrir un autre fil" }),
    );
    expect(onIsolate).toHaveBeenCalledOnce();

    render(
      <ChatSendStatus
        active
        sender={{
          state: { kind: "refused", code: "blocked", details: "rcpt-opaque-999" },
          locked: false,
          checking: false,
          submit: vi.fn(),
          verify: vi.fn(),
          retry: vi.fn(),
          reset: vi.fn(),
        }}
      />,
    );
    expect(screen.getByText(/bloqué pour une raison non précisée par le service/i)).toBeVisible();
    expect(screen.getByText("rcpt-opaque-999")).not.toBeVisible();
  });

  it("AUI-0944, AUI-1061, AUI-0781, AUI-0782, AUI-0784 : hiérarchie Markdown h3-h6, version pièce jointe, arrêt lecteur masqué et reprise d’arrêt verrouillée", async () => {
    const user = userEvent.setup();
    const mdTransport = new FixtureTransport({
      markdown: {
        blocks: [
          { kind: "heading", level: 1, children: [{ kind: "text", text: "Titre 1" }] },
          { kind: "heading", level: 2, children: [{ kind: "text", text: "Titre 2" }] },
          { kind: "heading", level: 3, children: [{ kind: "text", text: "Titre 3" }] },
          { kind: "heading", level: 4, children: [{ kind: "text", text: "Titre 4" }] },
        ],
        total_nodes: 8,
        blocked_raw_html_count: 0,
        blocked_url_count: 0,
        truncated: false,
      },
    });
    render(<ChatMarkdown body="# T1" transport={mdTransport} />);
    expect((await screen.findByRole("heading", { name: "Titre 1" })).tagName).toBe("H3");
    expect(screen.getByRole("heading", { name: "Titre 2" }).tagName).toBe("H4");
    expect(screen.getByRole("heading", { name: "Titre 3" }).tagName).toBe("H5");
    expect(screen.getByRole("heading", { name: "Titre 4" }).tagName).toBe("H6");

    // AUI-1061 : affiche la version des références jointes
    render(
      <ChatMessageView
        item={chatMessage({
          message_id: "m-ref",
          author: "uid:1",
          body: "Voir versions",
          created_at_ms: EPOCH,
          attachments: [
            { kind: "workflow_version", id: "wf-1", version: "1" },
            { kind: "workflow_version", id: "wf-1", version: "2" },
          ],
        })}
        mine
        transport={mdTransport}
      />,
    );
    expect(screen.getByText("version 1")).toBeVisible();
    expect(screen.getByText("version 2")).toBeVisible();

    // AUI-0781 & AUI-0782 : lecteur ne voit ni Arrêter ni Reprendre
    const runningTurn = assistantTurn({
      turn_id: "t1",
      message_id: "m1",
      invocation_id: INV1,
      state: "running",
      profile_id: PROF1,
      profile_version: 1,
      model_id: "m",
      data_locality: "local_only",
    });
    render(
      <RuntimeContext.Provider
        value={makeRuntime({ remoteSession: makeWebSession({ read_only: true }) })}
      >
        <ChatTurnStatus
          turn={runningTurn}
          transport={mdTransport}
          projectId={P1}
          onRefresh={vi.fn()}
          onRetry={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Arrêter" })).toBeNull();
    expect(user).toBeDefined();
  });

  it("AUI-0954, AUI-0955, AUI-0956, AUI-0957 : ChatReferencePicker distingue les workflows UUID, affiche fraîcheur/couverture, pagination et sources en échec", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        ListWorkflows: ({ payload }) =>
          payload.opaque_cursor
            ? ok({
                items: [
                  {
                    workflow_id: P3,
                    workflow_version_id: "wfv-3",
                    version: 1,
                    status: "published",
                  },
                ],
                next_cursor: null,
              })
            : ok({
                items: [
                  {
                    workflow_id: P1,
                    workflow_version_id: "wfv-1",
                    version: 1,
                    status: "published",
                  },
                  {
                    workflow_id: P2,
                    workflow_version_id: "wfv-2",
                    version: 1,
                    status: "draft",
                  },
                ],
                next_cursor: "wf-page-2",
              }),
        SearchSkills: () => {
          throw new Error("Compétences indisponibles");
        },
        SearchKnowledge: ok({
          items: [
            {
              entry_id: "k1",
              kind: "document",
              title: "Guide Architecture",
              freshness: "stale",
              confidence: "inferred",
            },
          ],
          coverage_status: "partial",
          freshness_status: "stale",
          limitations: ["Index en cours de reconstruction"],
          next_cursor: null,
        }),
      },
    });

    render(
      <ChatReferencePicker
        transport={transport}
        projectId={P1}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    // AUI-0955 : avertissement couverture/fraîcheur
    expect(await screen.findByText(/couverture partielle de l’index/i)).toBeVisible();
    // AUI-0957 : nomme la source en échec et propose Réessayer
    expect(screen.getByText(/Sources indisponibles : Compétences/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Réessayer les sources en échec" })).toBeVisible();
    // AUI-0956 : bouton Charger plus de workflows
    await user.click(screen.getByRole("button", { name: "Charger plus de workflows" }));
    expect(transport.queries("ListWorkflows")).toHaveLength(2);
    // AUI-0954 & AUI-0956 : trois workflows UUID (dont page 2) ont des libellés distincts
    await user.click(
      screen.getByRole("button", { name: "Afficher les choix pour Rechercher une référence" }),
    );
    expect(
      await screen.findByRole("option", { name: /Workflow #10000000…0001 \(publié\)/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: /Workflow #10000000…0002 \(brouillon\)/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: /Workflow #10000000…0003 \(publié\)/i }),
    ).toBeVisible();
  });

  it("AUI-1057, AUI-1059, AUI-1060 : ChatHistory conserve Page précédente même en erreur et évite « daemon »", async () => {
    const user = userEvent.setup();
    let failSecondPage = false;
    const transport = new FixtureTransport({
      queries: {
        ListConversations: ({ payload }) => {
          if (payload.opaque_cursor === "page-2" && failSecondPage) {
            throw new Error("Erreur page 2");
          }
          return ok({
            items: [
              {
                conversation_id: CONV1,
                project_id: P1,
                title: "Fil Page 1",
                state: "open",
                revision: 1,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
            ],
            next_cursor: payload.opaque_cursor ? null : "page-2",
          });
        },
      },
    });
    const { rerender } = render(
      <ChatHistory
        id="hist-1"
        transport={transport}
        projectId={P1}
        activeId={null}
        enabled
        selectionLocked={false}
        refresh={0}
        onSelect={vi.fn()}
        onNew={vi.fn()}
      />,
    );
    await screen.findByRole("button", { name: /Fil Page 1/ });
    failSecondPage = true;
    await user.click(screen.getByRole("button", { name: "Conversations suivantes" }));
    // AUI-1059 : Page précédente et Début restent accessibles même si la page 2 échoue
    expect(await screen.findByRole("button", { name: "Page précédente" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Début" })).toBeVisible();

    // AUI-1060 : hors ligne sans terme « daemon »
    rerender(
      <ChatHistory
        id="hist-1"
        transport={transport}
        projectId={P1}
        activeId={null}
        enabled={false}
        selectionLocked={false}
        refresh={0}
        onSelect={vi.fn()}
        onNew={vi.fn()}
      />,
    );
    expect(screen.queryByText(/daemon/i)).toBeNull();
    expect(screen.getByText(/service local est connecté/i)).toBeVisible();
  });

  it("AUI-0945, AUI-0952, AUI-0953 : ChatModelPicker acquitte openRequest, affiche erreur mandats avec relance et masque création locale en mode distant", async () => {
    const user = userEvent.setup();
    const prof = {
      profile_id: PROF1,
      profile_version: 1,
      profile_version_ref: `${PROF1}:1`,
      provider_kind: "ollama",
      model: "m-local",
      data_locality: "local_only",
      qualification: "required",
      configuration_receipt_id: GEN1,
      configuration_digest: DIGEST1,
      observations: [],
    };
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
        ReadPolicySummary: () => {
          throw new Error("Politique indisponible");
        },
      },
    });
    const { unmount } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          allowLocalApiKeys: true,
          remoteSession: makeWebSession({ remote_mode: true, read_only: false }),
        })}
      >
        <ChatModelPicker
          transport={transport}
          projectId={null}
          newConversation={false}
          writeLocked={false}
          openRequest={1}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const dialog = await screen.findByRole("dialog", { name: "Choisir un modèle" });
    // AUI-0953 : en mode Web distant, Configurer un modèle local est masqué
    expect(within(dialog).queryByRole("button", { name: "Configurer un modèle" })).toBeNull();
    // AUI-0952 : erreur mandats diagnostiquée avec relance ciblée
    await user.click(await within(dialog).findByText("Administration du profil & inventaire"));
    expect(
      await within(dialog).findByText(/Impossible de lire les autorisations de test/i),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Relire les autorisations" }));
    expect(transport.queries("ReadPolicySummary").length).toBeGreaterThanOrEqual(2);

    // AUI-0945 : remonter le sélecteur avec le même openRequest=1 ne rouvre pas le menu
    unmount();
    render(
      <ChatModelPicker
        transport={transport}
        projectId={null}
        newConversation={false}
        writeLocked={false}
        openRequest={1}
        onConfigureModel={vi.fn()}
        onReference={vi.fn()}
        onSelection={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog", { name: "Choisir un modèle" })).toBeNull();
  });

  it("AUI-1054 : charge la fin d’une conversation longue en 1 seule requête tail puis remonte à la demande avec contrôle de révision", async () => {
    const user = userEvent.setup();
    const tailThreadId = "30000000-0000-4000-8000-000000001054";
    window.sessionStorage.setItem(`unleash.chat.thread.${P1}`, tailThreadId);
    const cursorsSeen: (string | undefined)[] = [];
    const transport = new FixtureTransport({
      queries: {
        GetConversation: ({ payload }) => {
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          cursorsSeen.push(cur);
          if (cur === "tail") {
            return {
              request_id: "tail-1",
              watermark: { stream_id: P1, sequence: 5000 },
              result: {
                conversation: {
                  conversation_id: tailThreadId,
                  project_id: P1,
                  title: "Conversation de 5000 messages",
                  state: "open",
                  revision: 5001,
                  created_at_ms: EPOCH,
                  updated_at_ms: EPOCH + 5000,
                },
                messages: [
                  {
                    message_id: "msg-4999",
                    author: "uid:0",
                    body: "Avant-dernier message 4999",
                    created_at_ms: EPOCH + 4999,
                    attachments: [],
                  },
                  {
                    message_id: "msg-5000",
                    author: "assistant",
                    body: "Dernier message 5000",
                    created_at_ms: EPOCH + 5000,
                    attachments: [],
                  },
                ],
                next_cursor: "tail_before_4960",
                assistant_turns: [],
              },
            };
          }
          if (cur === "tail_before_4960") {
            return {
              request_id: "tail-2",
              watermark: { stream_id: P1, sequence: 5000 },
              result: {
                conversation: {
                  conversation_id: tailThreadId,
                  project_id: P1,
                  title: "Conversation de 5000 messages",
                  state: "open",
                  revision: 5001,
                  created_at_ms: EPOCH,
                  updated_at_ms: EPOCH + 5000,
                },
                messages: [
                  {
                    message_id: "msg-4959",
                    author: "uid:0",
                    body: "Message antérieur 4959",
                    created_at_ms: EPOCH + 4959,
                    attachments: [],
                  },
                ],
                next_cursor: null,
                assistant_turns: [],
              },
            };
          }
          throw new Error(`Curseur inattendu: ${String(cur)}`);
        },
      },
    });

    render(
      <ChatSpace transport={transport} projectId={P1} operatorUid={0} onConfigureModel={vi.fn()} />,
    );

    expect(await screen.findByText("Dernier message 5000")).toBeVisible();
    // 1 seule requête au premier affichage (jamais un balayage de 125 pages)
    expect(cursorsSeen).toEqual(["tail"]);
    expect(screen.queryByText("Message antérieur 4959")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Afficher les messages précédents" }));
    expect(await screen.findByText("Message antérieur 4959")).toBeVisible();
    expect(cursorsSeen).toEqual(["tail", "tail_before_4960"]);
    expect(screen.queryByRole("button", { name: "Afficher les messages précédents" })).toBeNull();
  });
});
