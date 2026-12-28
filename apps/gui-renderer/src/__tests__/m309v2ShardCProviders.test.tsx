// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { LocalProviderProfileForm } from "../components/LocalProviderProfileForm";
import { ProviderProbeOutcome } from "../components/ProviderProbeOutcome";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import type { DynamicModelCatalogResponse } from "../ipc/enterpriseCatalog";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  GuiCommandInput,
  NativeSecretImportSpec,
  QueryResponse,
} from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { FixtureTransport } from "../test/fixtureTransport";

const P1 = "10000000-0000-4000-8000-000000000101";
const P2 = "10000000-0000-4000-8000-000000000102";
const P_ABSENT = "10000000-0000-4000-8000-000000000199";
const PROF1 = "20000000-0000-4000-8000-000000000101";
const PROF2 = "20000000-0000-4000-8000-000000000102";
const PROF_REVOKED = "20000000-0000-4000-8000-000000000103";
const PROF_ABSENT = "20000000-0000-4000-8000-000000000199";
const GEN1 = "40000000-0000-4000-8000-000000000101";
const DIGEST1 = `sha256:${"b".repeat(64)}`;
const EPOCH = 1_767_221_280_000;

function ok(result: unknown): QueryResponse {
  return { request_id: "m309v2-sc", watermark: { stream_id: GEN1, sequence: 1 }, result };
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
    csrf_token: "csrf-sc",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    ...overrides,
  };
}

function makeEnterpriseRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
  const workspace: PersistentWorkspaceStatus = {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Atelier Confine QA",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 128 * 1024 * 1024,
    skills_dir: "/workspace/skills",
  };
  const session = makeWebSession({
    auth_mode: "persistent_confined_ui",
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
    ai_guard_providers_url: "https://ai-guard.qa.k8s.home.arpa/providers",
    persistent_workspace: workspace,
  });
  return makeRuntime({
    runtimeMode: "web",
    remoteSession: session,
    persistentWorkspace: workspace,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: true,
    ...overrides,
  });
}

function readProviderCss(): string {
  return readFileSync(resolve(process.cwd(), "src/components/providerProfilesV2.css"), "utf8");
}

function makeProfileRow(
  id: string,
  model: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    profile_id: id,
    profile_version: 1,
    profile_version_ref: `provider-profile:${id}:1`,
    provider_kind: "ollama",
    model,
    data_locality: "local_only",
    placement_class: "local_loopback",
    qualification: "qualified",
    ...extra,
  };
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
});

describe("M309 v2 Shard C — Catalogue entreprise (EnterpriseManagedModelsView)", () => {
  it("AUI-3400, AUI-3512, AUI-3403, AUI-3978 : catalogue entreprise charge et actualise /api/v1/models, filtre les statuts non actifs et traduit sans badge succès les statuts inconnus", async () => {
    const user = userEvent.setup();
    const meta = document.createElement("meta");
    meta.setAttribute("name", "unleash-base-path");
    meta.setAttribute("content", "/ui-proxy/ws-1");
    document.head.appendChild(meta);

    const mixedPayload: DynamicModelCatalogResponse = {
      source: "c14_gateway_live",
      fetched_at: "2026-12-27T10:00:00Z",
      policy_locked: true,
      default_model_id: "astra-6.3",
      models: [
        {
          id: "astra-6.3",
          display_name: "Astra 6.3",
          provider: "OVPT",
          capabilities: ["reasoning"],
          context_window: 262144,
          status: "ACTIVE",
          is_default: true,
        },
        {
          id: "revoked-m",
          display_name: "Modèle Révoqué",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "revoked",
          is_default: false,
        },
        {
          id: "suspended-m",
          display_name: "Modèle Suspendu",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "suspended",
          is_default: false,
        },
        {
          id: "disabled-m",
          display_name: "Modèle Désactivé",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "disabled",
          is_default: false,
        },
        {
          id: "deprecated-upper",
          display_name: "Modèle Obsolète",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "DEPRECATED",
          is_default: false,
        },
        {
          id: "mystery-m",
          display_name: "Modèle Inconnu",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "experimental_canary",
          is_default: false,
        },
      ],
    };

    const allDisabledPayload: DynamicModelCatalogResponse = {
      source: "c14_gateway_live",
      fetched_at: "2026-12-27T10:05:00Z",
      policy_locked: true,
      default_model_id: null,
      models: [
        {
          id: "only-disabled",
          display_name: "Seul Désactivé",
          provider: "OVPT",
          capabilities: [],
          context_window: 32000,
          status: "disabled",
          is_default: false,
        },
      ],
    };

    let callIndex = 0;
    const fetchSpy = vi.fn((input: URL | RequestInfo) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      callIndex += 1;
      const body = url.includes("refresh=1") && callIndex >= 2 ? allDisabledPayload : mixedPayload;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    const transport = new FixtureTransport();
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );

    const activeList = await screen.findByTestId("enterprise-models-list");
    expect(fetchSpy).toHaveBeenCalledWith("/ui-proxy/ws-1/api/v1/models", expect.anything());
    expect(within(activeList).getByText("Astra 6.3")).toBeVisible();
    expect(within(activeList).queryByText("Modèle Révoqué")).toBeNull();
    expect(within(activeList).queryByText("Modèle Suspendu")).toBeNull();
    expect(within(activeList).queryByText("Modèle Désactivé")).toBeNull();
    expect(within(activeList).queryByText("Modèle Obsolète")).toBeNull();
    expect(within(activeList).queryByText("Modèle Inconnu")).toBeNull();

    const inactiveList = screen.getByTestId("enterprise-inactive-models-list");
    const revokedRow = within(inactiveList).getByTestId("enterprise-inactive-model-item-revoked-m");
    expect(within(revokedRow).getByText("Révoqué")).toBeVisible();
    expect(within(revokedRow).queryByText("Disponible")).toBeNull();
    expect(revokedRow.querySelector(".badge-success")).toBeNull();

    const suspendedRow = within(inactiveList).getByTestId(
      "enterprise-inactive-model-item-suspended-m",
    );
    expect(within(suspendedRow).getByText("Suspendu")).toBeVisible();
    expect(suspendedRow.querySelector(".badge-success")).toBeNull();

    const unknownRow = within(inactiveList).getByTestId("enterprise-inactive-model-item-mystery-m");
    expect(within(unknownRow).getByText("Statut indéterminé")).toBeVisible();
    expect(unknownRow.querySelector(".badge-success")).toBeNull();

    const deprecatedRow = within(inactiveList).getByTestId(
      "enterprise-inactive-model-item-deprecated-upper",
    );
    expect(within(deprecatedRow).getByText("Obsolète")).toBeVisible();

    await user.click(screen.getByTestId("enterprise-models-refresh"));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "/ui-proxy/ws-1/api/v1/models?refresh=1",
        expect.anything(),
      );
    });
    expect(await screen.findByText("Aucun modèle entreprise actif détecté.")).toBeVisible();
    expect(screen.queryByTestId("enterprise-models-list")).toBeNull();
  });

  it("AUI-3402, AUI-3404, AUI-3511, AUI-3513 : erreurs catalogue vs vide, annulation au démontage, provenance repli local et distinction du défaut de secours", async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    let mode: "fail" | "live" | "fallback" | "hang" = "fail";

    const liveCatalog: DynamicModelCatalogResponse = {
      source: "c14_gateway_live",
      fetched_at: "2026-12-27T11:00:00Z",
      policy_locked: true,
      default_model_id: "astra-6.3",
      models: [
        {
          id: "astra-6.3",
          display_name: "Astra 6.3",
          provider: "OVPT",
          capabilities: ["reasoning"],
          context_window: 262144,
          status: "active",
          is_default: true,
        },
      ],
    };
    const fallbackCatalog: DynamicModelCatalogResponse = {
      source: "active_profiles_fallback",
      fetched_at: "2026-12-27T11:05:00Z",
      policy_locked: true,
      default_model_id: "local-first",
      models: [
        {
          id: "local-first",
          display_name: "Local First",
          provider: "Ollama",
          capabilities: [],
          context_window: null,
          status: "active",
          is_default: true,
        },
      ],
    };

    const fetchSpy = vi.fn((_input: URL | RequestInfo, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      if (mode === "fail") {
        return Promise.resolve(new Response("error", { status: 503 }));
      }
      if (mode === "hang") {
        return new Promise<Response>(() => {
          // Intentionally unresolved to test abort on unmount.
        });
      }
      const payload = mode === "live" ? liveCatalog : fallbackCatalog;
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    const { unmount } = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-3402 : échec initial n'affiche PAS l'état vide "Aucun modèle entreprise actif détecté."
    expect(await screen.findByTestId("enterprise-models-error")).toBeVisible();
    expect(screen.queryByText("Aucun modèle entreprise actif détecté.")).toBeNull();

    // Passe en mode live -> affiche "Par défaut"
    mode = "live";
    await user.click(screen.getByTestId("enterprise-models-error-retry"));
    expect(await screen.findByText("Astra 6.3")).toBeVisible();
    expect(screen.getByText("Par défaut")).toBeVisible();

    // Échec d'actualisation avec données précédentes conserve Astra 6.3
    mode = "fail";
    await user.click(screen.getByTestId("enterprise-models-refresh"));
    expect(await screen.findByTestId("enterprise-models-error")).toHaveTextContent(
      /Actualisation impossible/,
    );
    expect(screen.getByText("Astra 6.3")).toBeVisible();

    // AUI-3511 + AUI-3513 : bascule vers repli local affiche la provenance, la dernière découverte réussie et « Proposition de secours »
    mode = "fallback";
    await user.click(screen.getByTestId("enterprise-models-refresh"));
    const fallbackNotice = await screen.findByTestId("enterprise-models-fallback-notice");
    expect(fallbackNotice).toHaveTextContent(/Repli local sur les profils du service/);
    expect(fallbackNotice).toHaveTextContent(/Dernière découverte passerelle réussie/);
    expect(screen.getByTestId("enterprise-model-fallback-default-local-first")).toHaveTextContent(
      "Proposition de secours",
    );
    expect(screen.queryByText("Par défaut")).toBeNull();

    // AUI-3404 : démonter pendant une actualisation manuelle annule le contrôleur courant
    mode = "hang";
    await user.click(screen.getByTestId("enterprise-models-refresh"));
    const lastSignal = signals[signals.length - 1];
    expect(lastSignal?.aborted).toBe(false);
    unmount();
    expect(lastSignal?.aborted).toBe(true);
  });

  it("AUI-3514, AUI-3515, AUI-3516 : pagination de secours au-delà de 50 profils, annonce de limite 512 avec défaut visible et désambiguïsation des intitulés", async () => {
    const fallbackPayload: DynamicModelCatalogResponse = {
      source: "active_profiles_fallback",
      fetched_at: "2026-12-27T11:10:00Z",
      policy_locked: true,
      default_model_id: "equipe-a/analyse",
      models: [
        {
          id: "equipe-a/analyse",
          display_name: "Analyse",
          provider: "Ollama",
          capabilities: [],
          context_window: null,
          status: "active",
          is_default: true,
        },
        {
          id: "equipe-b/analyse",
          display_name: "Analyse",
          provider: "Ollama",
          capabilities: [],
          context_window: null,
          status: "active",
          is_default: false,
        },
      ],
    };

    const bigGatewayModels = Array.from({ length: 512 }, (_, idx) => ({
      id: `gw-model-${String(idx + 1)}`,
      display_name: `Modèle GW ${String(idx + 1)}`,
      provider: "OVPT",
      capabilities: [],
      context_window: 65536,
      status: "active",
      is_default: false,
    }));
    const truncatedGatewayPayload: DynamicModelCatalogResponse = {
      source: "c14_gateway_live",
      fetched_at: "2026-12-27T11:15:00Z",
      policy_locked: true,
      default_model_id: "model-513-preferred",
      models: bigGatewayModels,
    };

    let serveGateway = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(serveGateway ? truncatedGatewayPayload : fallbackPayload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );

    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ payload }) => {
          if (payload.after_profile_id === null || payload.after_profile_id === undefined) {
            return ok({
              profiles: [
                makeProfileRow(PROF1, "equipe-a/analyse"),
                makeProfileRow(PROF_REVOKED, "revoked-page1", { subject_status: "revoked" }),
              ],
              next_after_profile_id: PROF1,
            });
          }
          return ok({
            profiles: [makeProfileRow(PROF2, "modele-page-2")],
            next_after_profile_id: null,
          });
        },
      },
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-3516 : désambiguïsation des deux modèles nommés « Analyse »
    expect(await screen.findByText("Analyse (equipe-a)")).toBeVisible();
    expect(screen.getByText("Analyse (equipe-b)")).toBeVisible();

    // AUI-3514 : le modèle de la page 2 est découvert et le profil révoqué est écarté
    expect(await screen.findByText("modele-page-2")).toBeVisible();
    expect(screen.queryByText("revoked-page1")).toBeNull();
    unmount();

    // AUI-3515 : annonce la limite 512 et rend visible default_model_id hors fenêtre
    serveGateway = true;
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ProviderProfilesPanel transport={transport} />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("enterprise-models-truncated-notice")).toHaveTextContent(
      /512 modèles reçus/,
    );
    expect(screen.getByTestId("enterprise-models-default-outside-limit")).toHaveTextContent(
      "model-513-preferred",
    );
  });
});

describe("M309 v2 Shard C — Panneau Profils (ProviderProfilesPanel & ProviderProbeOutcome)", () => {
  it("AUI-3398, AUI-3399, AUI-4475 : résolution URL de portée projet, restauration de fiche sur page suivante et consultation seule pour cible retirée", async () => {
    window.history.replaceState(null, "", `/?modelScope=${P2}&modelProfile=${PROF2}`);
    const setProjectId = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([
          { project_id: P1, name: "Projet Alpha" },
          { project_id: P2, name: "Projet Bêta" },
        ]),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        GetDaemonStatus: ok({ authority_generation: GEN1, owner_uid: 501 }),
        ListProviderProfiles: ({ project_id, payload }) => {
          if (project_id !== P2) {
            return ok({
              profiles: [makeProfileRow(PROF1, "alpha-only")],
              next_after_profile_id: null,
            });
          }
          if (payload.after_profile_id === null || payload.after_profile_id === undefined) {
            return ok({
              profiles: [
                makeProfileRow(PROF1, "beta-page-1"),
                makeProfileRow(PROF_REVOKED, "beta-revoked", { subject_status: "revoked" }),
              ],
              next_after_profile_id: PROF1,
            });
          }
          return ok({
            profiles: [makeProfileRow(PROF2, "beta-page-2")],
            next_after_profile_id: null,
          });
        },
        GetProviderProfile: ({ payload }) =>
          ok({
            ...makeProfileRow(
              String(payload.profile_id),
              payload.profile_id === PROF_REVOKED ? "beta-revoked" : "beta-page-2",
              payload.profile_id === PROF_REVOKED ? { subject_status: "revoked" } : undefined,
            ),
            configuration_receipt_id: GEN1,
            configuration_digest: DIGEST1,
            observations: [],
          }),
      },
    });

    const { unmount } = render(
      <ProjectContext.Provider value={{ projectId: P1, setProjectId, workspace: null }}>
        <ProviderProfilesPanel transport={transport} />
      </ProjectContext.Provider>,
    );

    // AUI-3398 : ouvre P2 (Projet Bêta) au lieu de P1 actif
    // AUI-3399 : retrouve PROF2 sur la page 2 et met à jour modelCursor
    expect(await screen.findByRole("heading", { name: "beta-page-2" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Portée" })).toHaveValue("Projet Bêta");
    expect(window.location.search).toContain(`modelScope=${P2}`);
    expect(window.location.search).toContain(`modelProfile=${PROF2}`);
    expect(window.location.search).toContain(`modelCursor=${PROF1}`);
    unmount();

    // AUI-3398 : projet absent dans l'URL annoncé sans écraser modelScope
    window.history.replaceState(null, "", `/?modelScope=${P_ABSENT}`);
    const missingScopeView = render(
      <ProjectContext.Provider value={{ projectId: P1, setProjectId, workspace: null }}>
        <ProviderProfilesPanel transport={transport} />
      </ProjectContext.Provider>,
    );
    expect(await screen.findByTestId("provider-missing-scope-project")).toHaveTextContent(P_ABSENT);
    expect(window.location.search).toContain(`modelScope=${P_ABSENT}`);
    missingScopeView.unmount();

    // AUI-3399 : profil absent sur toutes les pages annoncé
    window.history.replaceState(null, "", `/?modelScope=${P2}&modelProfile=${PROF_ABSENT}`);
    const missingProfView = render(<ProviderProfilesPanel transport={transport} />);
    expect(await screen.findByTestId("provider-missing-url-profile")).toHaveTextContent(
      PROF_ABSENT,
    );
    missingProfView.unmount();

    // AUI-4475 : lien vers profil retiré annoncé et limité à la consultation seule
    window.history.replaceState(null, "", `/?modelScope=${P2}&modelProfile=${PROF_REVOKED}`);
    render(<ProviderProfilesPanel transport={transport} />);
    expect(await screen.findByTestId("provider-revoked-target-notice")).toBeVisible();
    expect(await screen.findByTestId("selected-profile-revoked-notice")).toBeVisible();
    expect(screen.getByRole("button", { name: "Vérifier la configuration" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Choisir un mandat de connexion" })).toBeDisabled();
  });

  it("AUI-3128, AUI-4848, AUI-4473, AUI-4849 : alerte encadrée avec Réessayer la lecture, garde des graphiques avant lecture réussie et état vide sans double cadre", async () => {
    const user = userEvent.setup();
    let listPhase: "error" | "empty" | "reload_error" = "error";
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        GetDaemonStatus: ok({ authority_generation: GEN1 }),
        ListProviderProfiles: () => {
          if (listPhase === "error" || listPhase === "reload_error") {
            throw new Error("Service indisponible");
          }
          return ok({ profiles: [], next_after_profile_id: null });
        },
      },
    });

    const { container } = render(<ProviderProfilesPanel transport={transport} />);

    // AUI-4848 + AUI-3128 : alerte encadrée avec bouton « Réessayer la lecture »
    const errorBox = await screen.findByTestId("provider-profiles-error");
    expect(errorBox).toHaveClass("space-error-box");
    expect(errorBox).toHaveTextContent("Échec de lecture des profils");
    expect(errorBox).toHaveTextContent("Impossible de lire les profils.");
    const retryBtn = within(errorBox).getByTestId("provider-profiles-retry");
    expect(retryBtn).toHaveTextContent("Réessayer la lecture");

    // AUI-4473 : aucun graphique de coût chiffré avant première lecture réussie
    expect(screen.queryByTestId("model-cost-chart")).toBeNull();

    // Réessayer -> lecture vide réussie -> graphique autorisé + EmptyState sans double cadre (.provider-empty absent)
    listPhase = "empty";
    await user.click(retryBtn);
    expect(await screen.findByText("Aucun profil dans cette portée.")).toBeVisible();
    expect(screen.getByTestId("model-cost-chart")).toBeVisible();
    // AUI-4849 : aucun conteneur .provider-empty autour de .ui-empty-state
    expect(container.querySelector(".provider-empty")).toBeNull();
    expect(container.querySelector(".ui-empty-state")).not.toBeNull();

    // AUI-4473 : échec d'une relecture signale les données antérieures conservées
    listPhase = "reload_error";
    await user.click(screen.getByRole("button", { name: "Plus d’actions profils" }));
    await user.click(await screen.findByRole("menuitem", { name: "Actualiser les profils" }));
    expect(await screen.findByTestId("provider-analytics-stale-notice")).toBeVisible();
  });

  it("AUI-4474, AUI-4850, AUI-4851, AUI-4911 : confirmation réelle de mandat, piste de reprise sans motif de sonde, motif du bouton par défaut et distinction assistant vs saisie manuelle", async () => {
    const user = userEvent.setup();
    let policyDecision: "accepted" | "rejected" = "accepted";
    let returnActiveMandate = false;
    let grantedReceiptId = "";

    const row = makeProfileRow(PROF1, "qwen3:8b", { qualification: "required" });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        GetDaemonStatus: ok({ authority_generation: GEN1, owner_uid: 501 }),
        ReadSettings: () => {
          throw new Error("Préférence indisponible");
        },
        ListProviderProfiles: ok({ profiles: [row], next_after_profile_id: null }),
        GetProviderProfile: ok({
          ...row,
          configuration_receipt_id: GEN1,
          configuration_digest: DIGEST1,
          observations: [],
          latest_probe_outcome: {
            probe_id: "probe-1",
            phase: "inventory",
            state: "ended",
            outcome: "refused",
            reason: null,
            observed_at_ms: EPOCH,
          },
        }),
        ReadPolicySummary: () =>
          ok({
            global_policy: { revision: 1 },
            provider_probe_mandates: returnActiveMandate
              ? [
                  {
                    mandate_ref: grantedReceiptId,
                    principal_id: "uid:501",
                    scope_kind: "global",
                    scope_id: "global",
                    profile_id: PROF1,
                    profile_version: 1,
                    configuration_digest: DIGEST1,
                    phase: "connect",
                    status: "active",
                    locality: "local_only",
                    limits: { timeout_ms: 5000 },
                  },
                ]
              : [],
          }),
      },
      commands: {
        SetPolicy: (cmd) => {
          grantedReceiptId = cmd.command_id;
          return receipt(cmd, policyDecision);
        },
      },
    });

    render(<ProviderProfilesPanel transport={transport} />);
    await screen.findByRole("button", { name: /^qwen3:8b/ });

    // AUI-4911 : bouton principal nomme l'assistant et menu Plus identifie les entrées manuelles
    expect(screen.getByTestId("provider-wizard-open")).toHaveTextContent(
      "Assistant d’ajout de fournisseur",
    );
    await user.click(screen.getByRole("button", { name: "Plus d’actions profils" }));
    expect(await screen.findByTestId("provider-manual-local")).toHaveTextContent(
      "Ajouter un profil local",
    );
    expect(screen.getByTestId("provider-manual-cloud")).toHaveTextContent(
      "Ajouter un profil cloud",
    );
    await user.keyboard("{Escape}");

    // AUI-4850 : sonde refusée sans motif fournit une piste honnête vers Détails
    expect(screen.getByText(/Aucun motif de refus n’a été transmis par le service/i)).toBeVisible();

    // AUI-4851 : « Définir par défaut » grisé expose un motif visible lié par aria-describedby
    const setDefaultBtn = screen.getByRole("button", { name: "Définir qwen3:8b par défaut" });
    expect(setDefaultBtn).toBeDisabled();
    expect(setDefaultBtn).toHaveAccessibleDescription(/Préférence de modèle indisponible/i);
    expect(screen.getByTestId(`provider-default-reason-${PROF1}`)).toBeVisible();

    // AUI-4474 : mandat accepté mais non retrouvé dans la relecture ne prétend pas que le test est prêt
    await user.click(screen.getByRole("button", { name: /^qwen3:8b/ }));
    await user.click(screen.getByRole("button", { name: "Choisir un mandat de connexion" }));
    await user.click(
      await screen.findByRole("button", { name: "Accorder un mandat de connexion" }),
    );
    expect(
      await screen.findByText(/en attente de confirmation dans les mandats actifs/i),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Tester la connexion" })).toBeDisabled();

    // Une fois le mandat présent à la relecture -> confirmation explicite et bouton actif
    returnActiveMandate = true;
    await user.click(screen.getByRole("button", { name: "Accorder un mandat de connexion" }));
    expect(
      await screen.findByText(/Mandat temporaire confirmé et actif\. Vous pouvez lancer le test\./),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Tester la connexion" })).toBeEnabled();

    // Refus explicite
    policyDecision = "rejected";
    returnActiveMandate = false;
    await user.click(screen.getByRole("button", { name: "Actualiser les mandats de connexion" }));
    await user.click(
      await screen.findByRole("button", { name: "Accorder un mandat de connexion" }),
    );
    expect(await screen.findByText(/refusée par la politique active/i)).toBeVisible();

    // AUI-4850 : variante détail de ProviderProbeOutcome
    render(
      <ProviderProbeOutcome
        outcome={{
          probeId: "p-fail",
          phase: "connect",
          state: "ended",
          outcome: "failed",
          reason: null,
          observedAt: null,
        }}
        inDetailView
      />,
    );
    expect(screen.getByText(/Aucun motif d’échec n’a été transmis/i)).toBeVisible();
  });

  it("AUI-4852, AUI-3116, AUI-3117, AUI-4250 : priorité liste mobile avec volet repliable, styles CSS coût/devise sans chevauchement et description de portée visible sur grand écran", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );

    const row = makeProfileRow(PROF1, "llama3.3:latest", { qualification: "qualified" });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        GetDaemonStatus: ok({ authority_generation: GEN1 }),
        ListProviderProfiles: ok({ profiles: [row], next_after_profile_id: null }),
        GetProviderProfile: ok({
          ...row,
          configuration_receipt_id: GEN1,
          configuration_digest: DIGEST1,
          observations: [],
        }),
      },
    });

    render(<ProviderProfilesPanel transport={transport} />);
    const list = await screen.findByRole("list", { name: "Profils configurés" });
    const disclosure = screen.getByTestId("provider-analytics-disclosure");
    const summary = screen.getByTestId("provider-qualified-summary");

    // AUI-4852 : résumé court + liste AVANT le volet repliable des graphiques (fermé par défaut sur mobile)
    expect(summary).toHaveTextContent("1 / 1 profil qualifié");
    expect(disclosure).not.toHaveAttribute("open");
    expect(
      list.compareDocumentPosition(disclosure) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // AUI-4250 : la description de portée est rendue et non masquée à >= 801 px dans providerProfilesV2.css
    expect(screen.getByText("Profils rattachés à votre compte.")).toBeVisible();
    const css = readProviderCss();
    expect(css).not.toMatch(/@media\s*\(min-width:\s*801px\)[\s\S]*\.smart-field-description/);

    // AUI-3116 : règles @container / rotation XAxis + passage en 1 colonne <= 1180 px
    expect(css).toContain("@container (max-width: 520px)");
    expect(css).toContain("rotate(-40deg)");
    expect(css).toContain("@media (max-width: 1180px)");

    // AUI-3117 : montant/devise insécable et wrap de la ligne métrique
    expect(css).toMatch(/\.ui-chart-metric-value\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.ui-chart-metric-row\s*\{[^}]*flex-wrap:\s*wrap/);
  });
});

describe("M309 v2 Shard C — Assistant Fournisseur (ProviderSetupWizard)", () => {
  it("AUI-3182, AUI-4730, AUI-4910, AUI-4605 : coche et contraste filtre hébergement, retrait des étapes, détachement menu Plus sombre et filtrage Web distant", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport();

    const { unmount } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          hasNativeSecretChannel: false,
          remoteSession: makeWebSession({ remote_mode: true }),
        })}
      >
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-4605 : en Web distant, aucun onglet local ni présélection Ollama
    expect(screen.queryByRole("button", { name: /Local/ })).toBeNull();
    expect(screen.getByTestId("provider-wizard-selected-summary")).not.toHaveTextContent("Ollama");

    // AUI-3182 : filtre actif porte aria-pressed="true" et une coche visuelle
    const allTab = screen.getByRole("button", { name: "Tous" });
    expect(allTab).toHaveAttribute("aria-pressed", "true");
    expect(allTab.querySelector(".ui-family-tab-check")).not.toBeNull();
    const selfHostedTab = screen.getByRole("button", { name: "Auto-hébergé privé" });
    await user.click(selfHostedTab);
    expect(selfHostedTab).toHaveAttribute("aria-pressed", "true");
    expect(selfHostedTab.querySelector(".ui-family-tab-check")).not.toBeNull();
    expect(allTab.querySelector(".ui-family-tab-check")).toBeNull();

    // AUI-4730 : la barre d'étapes du dialogue porte ui-wizard-steps-dialog
    const stepsNav = screen.getByRole("navigation", { name: "Étapes de configuration" });
    expect(stepsNav).toHaveClass("ui-wizard-steps-dialog");
    unmount();

    // AUI-4605 : Web local distingue l'hôte du service du poste bureau
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          hasNativeSecretChannel: false,
          remoteSession: null,
        })}
      >
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Local (hôte du service)" })).toBeVisible();

    // Vérification CSS pour AUI-3182, AUI-4730 et AUI-4910
    const css = readProviderCss();
    expect(css).toContain(".ui-wizard-steps-dialog");
    expect(css).toContain("padding: 12px 20px 0;");
    expect(css).toMatch(/\[data-theme="dark"\]\s*\.ui-family-tab-active/);
    expect(css).toMatch(
      /\[data-theme="dark"\]\s*\.ui-overflow-popover[\s\S]*--ovpt-control-border/,
    );
    expect(css).not.toMatch(
      /\[data-theme="dark"\]\s*\.ui-overflow-popover\s*\{\s*box-shadow:\s*none;/,
    );
  });

  it("AUI-3471, AUI-3472, AUI-3473, AUI-4545 : reprise sécurisée d’étape wizard, alignement placement distant, options avancées fidèles et capacités déclarées exactes", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      commands: {
        SetProviderProfile: (cmd) => receipt(cmd, "completed"),
      },
    });

    // AUI-3471 : URL providerWizardStep=3 sans brouillon restauré repart à l'étape 1 avec explication
    window.history.replaceState(null, "", "/?providerWizardStep=3");
    const first = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          hasNativeSecretChannel: false,
          remoteSession: makeWebSession({ remote_mode: true }),
        })}
      >
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByTestId("provider-wizard-step-1")).toBeVisible();
    expect(screen.getByTestId("provider-wizard-step-reset-notice")).toBeVisible();

    // Avancer avec vLLM à l'étape 2 en Web distant
    await user.click(screen.getByTestId("provider-preset-vllm"));
    await user.click(screen.getByTestId("provider-wizard-next"));

    // AUI-3472 : en Web distant, le placement ne propose plus local_loopback (« sur ce poste »)
    const placementCombobox = screen.getByRole("combobox", { name: "Mode de placement" });
    expect(placementCombobox).toHaveValue("Auto-hébergé privé (réseau du service)");
    await user.click(placementCombobox);
    expect(screen.queryByRole("option", { name: /Local uniquement \(sur ce poste\)/i })).toBeNull();
    const selfHostedOption = await screen.findByRole("option", {
      name: /Auto-hébergé privé \(réseau du service\)/i,
    });
    expect(selfHostedOption).toBeVisible();
    await user.click(selfHostedOption);

    // AUI-3473 : les options avancées n'annoncent pas de certificats privés en session distante
    const advancedSummary = screen.getByText("Options avancées (en-têtes HTTP, concurrence)");
    expect(advancedSummary).toBeVisible();
    await user.click(advancedSummary);
    expect(screen.getByTestId("provider-wizard-remote-tls-note")).toBeVisible();

    // Passer à l'étape 3 (sauve le brouillon non sensible) puis simuler F5 avec URL restaurée
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.getByTestId("provider-wizard-step-3")).toBeVisible();
    first.unmount();

    // AUI-3471 : avec brouillon valide en sessionStorage, reprend bien vLLM à l'étape 3
    window.history.replaceState(null, "", "/?providerWizardStep=3&providerWizardPreset=vllm");
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          hasNativeSecretChannel: false,
          remoteSession: makeWebSession({ remote_mode: true }),
        })}
      >
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByTestId("provider-wizard-step-3")).toBeVisible();
    expect(screen.getByText(/Modèle vLLM/i)).toBeVisible();

    // AUI-4545 : saisir un modèle personnalisé contenant « pro » n'écrit aucune capacité déduite
    await user.click(screen.getByTestId("model-combobox-custom-toggle"));
    const customInput = screen.getByTestId("model-combobox-custom-input");
    await user.clear(customInput);
    await user.type(customInput, "mon-modele-pro-perso");
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(transport.commands("SetProviderProfile")).toHaveLength(1);
    });
    expect(
      transport.commands("SetProviderProfile")[0]?.request.payload.declared_capabilities,
    ).toEqual([]);
  });

  it("AUI-4546, AUI-4547, AUI-4548, AUI-4549 : retour pendant détection, politique OpenRouter libre, isolation fermeture sauvegarde tardive et ouverture options concurrence", async () => {
    const user = userEvent.setup();
    let resolvePendingSave: ((r: CommandReceipt) => void) | null = null;
    let holdSave = false;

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
        queries: {
          GetDaemonStatus: ok({ authority_generation: GEN1, owner_uid: 100 }),
          ReadPolicySummary: ok({ global_policy: { revision: 1 }, provider_probe_mandates: [] }),
          GetProviderProfile: () =>
            new Promise<QueryResponse>(() => {
              // Sonde volontairement lente pour tester le retour pendant probing.
            }),
        },
        commands: {
          BeginSecretImport: (cmd) => receipt(cmd, "completed"),
          SetSecretReference: (cmd) => receipt(cmd, "completed"),
          SetPolicy: (cmd) => receipt(cmd, "completed"),
          RevokeSubject: (cmd) => receipt(cmd, "completed"),
          SetProviderProfile: (cmd) => {
            if (holdSave) {
              return new Promise<CommandReceipt>((resolve) => {
                resolvePendingSave = resolve;
              });
            }
            return receipt(cmd, "completed");
          },
        },
      }),
      { completeNativeSecretImport: nativeImport },
    );

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const { rerender } = render(
      <RuntimeContext.Provider value={makeRuntime({ openrouterFreeOnly: true })}>
        <ProviderSetupWizard
          isOpen
          onClose={onClose}
          transport={transport}
          scope={null}
          onSaved={onSaved}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-4546 : lancer la détection puis cliquer Retour doit laisser Continuer actif sur Ollama
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-test-detect"));
    await user.click(screen.getByTestId("provider-wizard-back"));
    expect(screen.getByTestId("provider-wizard-next")).toBeEnabled();

    // AUI-4549 : saisir une concurrence invalide, replier <details>, puis Continuer ouvre et donne le focus
    await user.click(screen.getByTestId("provider-wizard-next"));
    const advSummary = screen.getByText(/Options avancées/);
    await user.click(advSummary);
    const inflightInput = screen.getByLabelText("Exécutions simultanées (1 à 50)");
    await user.clear(inflightInput);
    await user.type(inflightInput, "99");
    await user.click(advSummary); // replie les options avancées
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.getByTestId("provider-wizard-step2-error")).toBeVisible();
    expect(inflightInput.closest("details")).toHaveAttribute("open");
    expect(document.activeElement).toBe(inflightInput);
    expect(inflightInput).toHaveAttribute("aria-invalid", "true");

    // AUI-4547 : OpenRouter sous politique gratuite refuse un modèle personnalisé payant avant SetProviderProfile
    await user.click(screen.getByTestId("provider-wizard-back"));
    await user.click(screen.getByRole("button", { name: "Cloud chiffré" }));
    await user.click(screen.getByTestId("provider-preset-openrouter"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    expect(screen.getByTestId("provider-wizard-openrouter-free-notice")).toBeVisible();
    await user.click(screen.getByTestId("model-combobox-custom-toggle"));
    const customModel = screen.getByTestId("model-combobox-custom-input");
    await user.clear(customModel);
    await user.type(customModel, "openai/gpt-5");
    const commandsBeforePaid = transport.commands("SetProviderProfile").length;
    await user.click(screen.getByTestId("provider-wizard-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Politique modèles gratuits active/i,
    );
    expect(transport.commands("SetProviderProfile")).toHaveLength(commandsBeforePaid);

    // AUI-4548 : une sauvegarde tardive d'une session fermée ne referme pas une 2e session ouverte
    await user.clear(customModel);
    await user.type(customModel, "openrouter/free");
    const inPrice = screen.getByLabelText("Tarif d’entrée (USD / 1M jetons)");
    const outPrice = screen.getByLabelText("Tarif de sortie (USD / 1M jetons)");
    await user.clear(inPrice);
    await user.type(inPrice, "0");
    await user.clear(outPrice);
    await user.type(outPrice, "0");
    holdSave = true;
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(resolvePendingSave).not.toBeNull();
    });

    // Ferme la session 1 et ouvre la session 2
    rerender(
      <RuntimeContext.Provider value={makeRuntime({ openrouterFreeOnly: true })}>
        <ProviderSetupWizard
          isOpen={false}
          onClose={onClose}
          transport={transport}
          scope={null}
          onSaved={onSaved}
        />
      </RuntimeContext.Provider>,
    );
    rerender(
      <RuntimeContext.Provider value={makeRuntime({ openrouterFreeOnly: true })}>
        <ProviderSetupWizard
          isOpen
          onClose={onClose}
          transport={transport}
          scope={null}
          onSaved={onSaved}
        />
      </RuntimeContext.Provider>,
    );
    const pendingCmd = transport.commands("SetProviderProfile").at(-1)?.request;
    expect(pendingCmd).toBeDefined();
    const resolveSave = resolvePendingSave as ((r: CommandReceipt) => void) | null;
    if (resolveSave && pendingCmd) {
      await act(async () => {
        resolveSave(receipt(pendingCmd, "completed"));
        await Promise.resolve();
      });
    }
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("M309 v2 Shard C — Formulaires manuels & RemoteAccessWizard", () => {
  it("AUI-4240, AUI-4544, AUI-3838 : persistance brouillon local par portée, conservation du focus champ invalide et libellé redémarrage bureau vs Web", async () => {
    const user = userEvent.setup();
    const staleTransport = new FixtureTransport({
      queries: {
        ListProjects: ok([
          { project_id: P1, name: "Alpha" },
          { project_id: P2, name: "Bêta" },
        ]),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
        ReadSettings: ok({ revision: 1, chat_default_profile: null }),
        GetDaemonStatus: ok({ authority_generation: GEN1 }),
      },
      commands: {
        SetProviderProfile: () => {
          throw Object.assign(new Error("Stale"), {
            code: "StaleFence",
            reason_code: "STALE_AUTHORITY_GENERATION",
            retry_class: "never",
          });
        },
      },
    });

    // AUI-4240 : saisie manuelle locale restaurée après démontage/remontage et isolée par portée
    const firstPanel = render(<ProviderProfilesPanel transport={staleTransport} />);
    await screen.findByText("Aucun profil dans cette portée.");
    await user.click(screen.getByRole("button", { name: "Plus d’actions profils" }));
    await user.click(await screen.findByRole("menuitem", { name: "Ajouter un profil local" }));
    const endpointInput = screen.getByLabelText("Adresse du serveur");
    await user.clear(endpointInput);
    await user.type(endpointInput, "http://127.0.0.1:19999");
    const modelCombo = screen.getByRole("combobox", { name: "Modèle" });
    await user.type(modelCombo, "qwen3:draft");
    firstPanel.unmount();

    const restoredPanel = render(<ProviderProfilesPanel transport={staleTransport} />);
    expect(await screen.findByLabelText("Adresse du serveur")).toHaveValue(
      "http://127.0.0.1:19999",
    );
    expect(screen.getByRole("combobox", { name: "Modèle" })).toHaveValue("qwen3:draft");
    restoredPanel.unmount();

    // Isolation par portée dans LocalProviderProfileForm
    const scopedForm = render(
      <LocalProviderProfileForm transport={staleTransport} scope={P1} onSaved={vi.fn()} />,
    );
    expect(screen.getByLabelText("Adresse du serveur")).toHaveValue("http://127.0.0.1:11434");
    scopedForm.unmount();

    // AUI-4544 : focus conservé sur le champ endpoint invalide dans CloudProviderProfileForm
    const cloudView = render(
      <RuntimeContext.Provider
        value={makeRuntime({ runtimeMode: "web", hasNativeSecretChannel: false })}
      >
        <CloudProviderProfileForm
          transport={staleTransport}
          scope={null}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
      </RuntimeContext.Provider>,
    );
    const cloudEndpoint = screen.getByLabelText(/Adresse/i);
    await user.clear(cloudEndpoint);
    await user.type(cloudEndpoint, "http://insecure.example");
    await user.click(screen.getByRole("button", { name: "Enregistrer le profil" }));
    expect(document.activeElement).toBe(cloudEndpoint);
    cloudView.unmount();

    // AUI-3838 : message stale distingue mode Web hôte vs bureau local
    const webStale = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeWebSession({ remote_mode: true }),
        })}
      >
        <LocalProviderProfileForm transport={staleTransport} scope={P2} onSaved={vi.fn()} />
      </RuntimeContext.Provider>,
    );
    await user.type(screen.getByRole("combobox", { name: "Modèle" }), "qwen3:8b");
    await user.click(screen.getByRole("button", { name: "Enregistrer le profil" }));
    expect(await screen.findByText(/Le service Unleash hôte a redémarré/i)).toBeVisible();
    webStale.unmount();

    window.sessionStorage.clear();
    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <LocalProviderProfileForm transport={staleTransport} scope={P2} onSaved={vi.fn()} />
      </RuntimeContext.Provider>,
    );
    await user.type(screen.getByRole("combobox", { name: "Modèle" }), "qwen3:8b");
    await user.click(screen.getByRole("button", { name: "Enregistrer le profil" }));
    expect(await screen.findByText(/Le service local Unleash a redémarré/i)).toBeVisible();
  });

  it("AUI-4252, AUI-4508, AUI-4253 : étape active RemoteAccessWizard, dissociation contexte et presse-papiers et non-raccourcissement du minuteur Copié", async () => {
    // AUI-4252 + AUI-4508 : contexte sécurisé SANS writeText -> dissocié + sélection manuelle
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    vi.stubGlobal("navigator", { clipboard: undefined });

    const { unmount } = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );

    const step1Btn = screen.getByRole("button", { name: /État de la connexion/ });
    const step2Btn = screen.getByRole("button", { name: /Guide d’appairage/ });
    expect(step1Btn).toHaveAttribute("aria-current", "step");
    expect(step1Btn).toHaveClass("ui-wizard-step-tab-active");
    expect(step2Btn).not.toHaveClass("ui-wizard-step-tab-active");
    expect(screen.getByText("Contexte sécurisé actif")).toBeVisible();
    expect(screen.getByText(/Fonction de copie absente dans ce navigateur/i)).toBeVisible();

    fireEvent.click(step2Btn);
    expect(step2Btn).toHaveAttribute("aria-current", "step");
    expect(step2Btn).toHaveClass("ui-wizard-step-tab-active");
    expect(step1Btn).not.toHaveClass("ui-wizard-step-tab-active");

    fireEvent.click(screen.getByRole("button", { name: "Copier la commande d’appairage" }));
    expect(screen.getByTestId("remote-copy-feedback")).toHaveTextContent(
      /n’expose pas la fonction de copie automatique/i,
    );
    expect(screen.getByTestId("remote-select-command")).toBeVisible();
    unmount();

    // AUI-4508 : rejet de permission writeText explique le refus sans accuser HTTPS
    const rejectWriteText = vi.fn(() => Promise.reject(new Error("Permission denied")));
    vi.stubGlobal("navigator", { clipboard: { writeText: rejectWriteText } });
    const deniedView = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Guide d’appairage/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copier la commande d’appairage" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("remote-copy-feedback")).toHaveTextContent(
      /Accès au presse-papiers refusé par le navigateur/i,
    );
    deniedView.unmount();

    // AUI-4253 : deux copies rapprochées à t=0 et t=1000 ms conservent « Copié » à t=2000 ms
    vi.useFakeTimers();
    const resolveWriteText = vi.fn(() => Promise.resolve(undefined));
    vi.stubGlobal("navigator", { clipboard: { writeText: resolveWriteText } });
    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Guide d’appairage/ }));
    const copyBtn = screen.getByRole("button", { name: "Copier la commande d’appairage" });

    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(copyBtn).toHaveTextContent("Copié");

    await act(() => {
      vi.advanceTimersByTime(1000);
      return Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(copyBtn).toHaveTextContent("Copié");

    await act(() => {
      vi.advanceTimersByTime(1000); // t=2000 ms (> 1600 ms de la 1re copie, < 2600 ms de la 2e)
      return Promise.resolve();
    });
    expect(copyBtn).toHaveTextContent("Copié");

    await act(() => {
      vi.advanceTimersByTime(700); // t=2700 ms (> 2600 ms)
      return Promise.resolve();
    });
    expect(copyBtn).toHaveTextContent("Copier");

    // AUI-4252 : vérifier la règle CSS aria-current="step"
    expect(readProviderCss()).toContain('.ui-wizard-step-tab[aria-current="step"]');
  });
});
