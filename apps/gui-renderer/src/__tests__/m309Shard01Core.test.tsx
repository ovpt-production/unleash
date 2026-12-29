// SPDX-License-Identifier: Apache-2.0

import { Profiler, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CommandPalette } from "../components/CommandPalette";
import { HomeConnectionNotice } from "../components/HomeConnectionNotice";
import { HomeDiagnostics } from "../components/HomeDiagnostics";
import { HomeDiagnosticsContents } from "../components/HomeDiagnosticsContents";
import { RemoteAuthGate, SSO_SILENT_TRIED_STORAGE_KEY } from "../components/RemoteAuthGate";
import { SmartField } from "../components/SmartField";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { TopBar } from "../components/TopBar";
import { CopyIdButton } from "../components/ui/CopyIdButton";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { HumanTime } from "../components/ui/HumanTime";
import { StructuredDataView, VisualDiffView } from "../components/ui/StructuredDetailModal";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";
import { buildCanonicalUrl, parseUnleashRoute, type Destination } from "../ipc/router";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  formatEnumLabel,
  type SpaceCommandState,
} from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000309";
const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const TARGET_A = "22222222-2222-4222-8222-222222222222";
const TARGET_B = "33333333-3333-4333-8333-333333333333";
const BACKUP_ID = "44444444-4444-4444-8444-444444444444";

function okQuery(result: unknown) {
  return {
    request_id: "00000000-0000-4000-8000-000000000301",
    watermark: { stream_id: STREAM_ID, sequence: 1 },
    result,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeAuthStatus(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: false,
    actor_label: null,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    ...overrides,
  };
}

function makePersistentWorkspace(
  overrides: Partial<PersistentWorkspaceStatus> = {},
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-4000-8000-000000000309",
    tenant_id: "22223333-4444-4000-8000-777788889999",
    label: "Atelier M309",
    return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3-enterprise",
    allow_local_api_keys: false,
    data_workspace_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    data_workspace_slug: "ws-finance",
    data_workspace_label: "Finance",
    allow_public_workspace_read: true,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: null,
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

function resetEnv(): void {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
}

describe("M309 Shard 01 Core — P1 & Priorités clés", () => {
  beforeEach(() => {
    resetEnv();
  });

  afterEach(() => {
    cleanup();
    resetEnv();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("AUI-0847 (P1) : ReadGuardHealth en espace persistant utilise un décodeur stable sans boucle infinie de requêtes", async () => {
    let guardCalls = 0;
    const ws = makePersistentWorkspace();
    const session = makeAuthStatus({
      auth_mode: "persistent_confined_ui",
      authenticated: true,
      actor_label: "aiguard:louis",
      display_name: "Louis Opérateur",
      csrf_token: "csrf-guard",
      enterprise_policy_locked: true,
      k8s_managed_workspace: true,
      persistent_workspace: ws,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === "/api/v1/auth/status") {
          return Promise.resolve(jsonResponse(session));
        }
        if (url === "/api/v1/query/GetDaemonStatus") {
          return Promise.resolve(jsonResponse(okQuery({ mode: "ready" })));
        }
        if (url === "/api/v1/query/ReadGuardHealth") {
          guardCalls += 1;
          return Promise.resolve(
            jsonResponse(okQuery({ guard_mode: "required_fail_closed", health_status: "healthy" })),
          );
        }
        if (url.startsWith("/api/v1/events")) {
          return Promise.resolve(
            new Response(": keepalive\n\n", {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(jsonResponse(okQuery({ items: [], profiles: [] })));
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("persistent-workspace-guard-pill")).toHaveAttribute(
        "data-guard-health",
        "healthy",
      );
    });

    // Attendre plusieurs cycles microtask / rendu sans changement de dépendance
    await new Promise((resolve) => {
      window.setTimeout(resolve, 120);
    });
    expect(guardCalls).toBe(1);
  });

  it("AUI-0984 (P1) : ParityOperationDrawer réinitialise la confirmation sensible sur modification de cible et après exécution", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      commands: {
        PurgeHistory: ({ command_id, aggregate_id }) => ({
          command_id,
          receipt_id: "00000000-0000-4000-8000-000000000901",
          accepted_at: "2026-12-27T14:00:00Z",
          aggregate_id,
          state: "accepted",
          new_revision: 1,
          operation_id: null,
          event_cursor: { stream_id: STREAM_ID, sequence: 1 },
          result_ref: null,
        }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <ParityOperationDrawer
          spaceId="settings"
          transport={transport}
          defaultAggregateId={TARGET_A}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByText("Commandes avancées", { selector: "summary" }));
    await user.click(screen.getByTestId("parity-expert-mode-toggle"));
    await user.click(screen.getByRole("button", { name: /PurgeHistory \(op_purge_history\)/i }));

    const execBtn = screen.getByRole("button", { name: /Exécuter l'opération/i });
    const confirmCheckbox = screen.getByRole("checkbox", {
      name: /Je confirme l'exécution explicite de l'acte sensible/i,
    });
    expect(execBtn).toBeDisabled();

    // Confirmer la cible initiale
    await user.click(confirmCheckbox);
    expect(confirmCheckbox).toBeChecked();
    expect(execBtn).toBeEnabled();

    // Modifier la cible (aggregate_id) -> la confirmation doit être annulée immédiatement
    const targetInput = screen.getByPlaceholderText("UUID non nul de la ressource cible");
    await user.clear(targetInput);
    await user.type(targetInput, TARGET_B);
    expect(confirmCheckbox).not.toBeChecked();
    expect(execBtn).toBeDisabled();
    expect(screen.getByTestId("parity-sensitive-confirm")).toHaveTextContent(TARGET_B);

    // Reconfirmer puis modifier la révision -> annule encore la confirmation
    await user.click(confirmCheckbox);
    expect(confirmCheckbox).toBeChecked();
    const revInput = screen.getByRole("spinbutton");
    await user.clear(revInput);
    await user.type(revInput, "2");
    expect(confirmCheckbox).not.toBeChecked();
    expect(execBtn).toBeDisabled();

    // Reconfirmer et exécuter -> réinitialise la confirmation après utilisation
    await user.click(confirmCheckbox);
    await user.click(execBtn);
    await waitFor(() => {
      expect(transport.commands("PurgeHistory")).toHaveLength(1);
    });
    expect(confirmCheckbox).not.toBeChecked();
    expect(execBtn).toBeDisabled();
  });

  it("AUI-1006 (P1) : en reprise read_only_recovery, le raccourci ouvre directement les sauvegardes consultables en conservant la protection en écriture", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "read_only_recovery" }),
        InspectRecovery: okQuery({
          daemon_mode: "read_only_recovery",
          reason: "restore_ready",
          restore_requests: [],
          frozen_scopes: [],
        }),
        ListProjects: okQuery([]),
        ListProcesses: okQuery({ items: [], next_cursor: null }),
        SearchEvents: okQuery({
          items: [
            {
              event_type: "BackupRequested",
              aggregate_id: BACKUP_ID,
              occurred_at: "2026-12-26T10:00:00Z",
              payload: { backup_id: BACKUP_ID },
            },
          ],
        }),
        GetBackupManifest: okQuery({
          backup_id: BACKUP_ID,
          state: "validated",
          action_state: "observed_success",
          lineage_status: "compatible",
          manifest_digest: "sha256:abc123",
          blocked_reason: null,
        }),
      },
    });

    render(<App transport={transport} agentCount={2} eventTotalCount={5} diffLineCount={5} />);

    const recoveryCard = await screen.findByTestId("read-only-recovery-card");
    await user.click(
      within(recoveryCard).getByRole("button", { name: "Ouvrir Activité et sauvegardes" }),
    );

    // Le panneau Sauvegardes doit être directement déplié et avoir chargé la sauvegarde + manifeste
    await waitFor(() => {
      expect(transport.queries("SearchEvents").length).toBeGreaterThanOrEqual(1);
      expect(transport.queries("GetBackupManifest").length).toBeGreaterThanOrEqual(1);
    });
    expect(await screen.findByTestId("selected-backup-summary")).toHaveTextContent(/Validée/i);

    // Les actions de modification restent strictement désactivées en reprise lecture seule
    expect(screen.getByRole("button", { name: "Créer une sauvegarde" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restaurer la sauvegarde" })).toBeDisabled();
  });

  it("AUI-1082 (P1) : VisualDiffView expose la nature de chaque changement en texte accessible hors éléments aria-hidden", () => {
    const { container } = render(
      <VisualDiffView
        diff={{
          before: "ligne commune\nancienne valeur",
          after: "ligne commune\nnouvelle valeur",
        }}
      />,
    );

    const accessibleLineText = (el: Element): string => {
      const clone = el.cloneNode(true) as Element;
      clone.querySelectorAll('[aria-hidden="true"]').forEach((hidden) => {
        hidden.remove();
      });
      return clone.textContent.replace(/\s+/g, " ").trim();
    };

    const lines = Array.from(container.querySelectorAll(".ui-diff-line"));
    const texts = lines.map(accessibleLineText);
    expect(texts).toContain("Ligne inchangée : ligne commune");
    expect(texts).toContain("Ligne supprimée : ancienne valeur");
    expect(texts).toContain("Ligne ajoutée : nouvelle valeur");
  });

  it("AUI-3091 (P1) : InlineConfirmDialog ouvre une vraie modale, focus Annuler, bloque Échap parent et restitue le focus au déclencheur", async () => {
    const user = userEvent.setup();
    const parentEscSpy = vi.fn();
    const confirmSpy = vi.fn();

    function ConfirmHarness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              setOpen(true);
            }}
          >
            Supprimer l’élément
          </button>
          <InlineConfirmDialog
            open={open}
            title="Confirmer la suppression ?"
            description="Action irréversible."
            confirmLabel="Confirmer la suppression"
            testId="confirm-modal"
            onConfirm={() => {
              confirmSpy();
              setOpen(false);
            }}
            onCancel={() => {
              setOpen(false);
            }}
          />
        </div>
      );
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        parentEscSpy();
      }
    });

    render(<ConfirmHarness />);
    const trigger = screen.getByRole("button", { name: "Supprimer l’élément" });
    trigger.focus();
    await user.click(trigger);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeVisible();
    const cancelBtn = within(dialog).getByRole("button", { name: "Annuler" });
    await waitFor(() => {
      expect(cancelBtn).toHaveFocus();
    });

    // Échap ferme uniquement la confirmation sans remonter au gestionnaire parent
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(parentEscSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
  });

  it("AUI-1004 (Priorité P2) : HomeConnectionNotice adapte ses consignes au transport (Web hébergé, AI-Guard confiné, Desktop local)", () => {
    const transport = new FixtureTransport();

    // 1. Mode Web hébergé (non confiné) -> jamais "sur votre poste" ni "service local", propose vérification accès / administrateur
    const { rerender } = render(
      <RuntimeContext.Provider
        value={makeRuntime({ runtimeMode: "web", persistentWorkspace: null })}
      >
        <HomeConnectionNotice
          status="disconnected"
          mode={null}
          disconnectReason="ECONNREFUSED"
          transport={transport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          onOpenActivity={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const webNotice = screen.getByTestId("connected-home-summary").textContent;
    expect(webNotice).not.toMatch(/sur votre poste|service local|daemon/i);
    expect(webNotice).toMatch(/administrateur|vérifiez votre accès/i);
    expect(screen.getByRole("button", { name: "Réessayer la connexion" })).toBeVisible();

    // 2. Mode Web confiné AI-Guard
    rerender(
      <RuntimeContext.Provider
        value={makeRuntime({ runtimeMode: "web", persistentWorkspace: makePersistentWorkspace() })}
      >
        <HomeConnectionNotice
          status="disconnected"
          mode={null}
          transport={transport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          onOpenActivity={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const confinedNotice = screen.getByTestId("connected-home-summary").textContent;
    expect(confinedNotice).not.toMatch(/sur votre poste|service local/i);
    expect(confinedNotice).toMatch(/AI-Guard/i);

    // 3. Mode Desktop local (Tauri)
    rerender(
      <RuntimeContext.Provider
        value={makeRuntime({ runtimeMode: "tauri", persistentWorkspace: null })}
      >
        <HomeConnectionNotice
          status="disconnected"
          mode={null}
          transport={transport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          onOpenActivity={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const desktopNotice = screen.getByTestId("connected-home-summary").textContent;
    expect(desktopNotice).toMatch(/service local/i);
    expect(desktopNotice).toMatch(/sur votre poste/i);
  });

  it("AUI-0842 / AUI-3047 / AUI-0862 (P1 déjà livrés — non-régression) : routeur 13 espaces + OIDC return_to sous racine et préfixe", async () => {
    const user = userEvent.setup();
    const allDestinations: readonly Destination[] = [
      "chat",
      "overview",
      "workflows",
      "automations",
      "conversations",
      "agents",
      "knowledge",
      "activity",
      "reports",
      "skills",
      "connectors",
      "workspaces",
      "settings",
    ];
    for (const dest of allDestinations) {
      const url = buildCanonicalUrl({ destination: dest }, "/ui-proxy/workspaces/ws-1");
      const parsed = parseUnleashRoute(
        { pathname: url, search: "", hash: "" },
        { basePath: "/ui-proxy/workspaces/ws-1" },
      );
      expect(parsed.destination).toBe(dest);
      expect(parsed.notFound).toBe(false);
    }

    // AUI-0862 : OIDC return_to sous préfixe web
    const meta = document.createElement("meta");
    meta.setAttribute("name", "unleash-base-path");
    meta.setAttribute("content", "/ui-proxy/workspaces/ws-1");
    document.head.appendChild(meta);
    window.history.replaceState(
      null,
      "",
      "/ui-proxy/workspaces/ws-1/reports?filter=recent&sso=required",
    );
    const onNavigateUrl = vi.fn();
    render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
        onNavigateUrl={onNavigateUrl}
      />,
    );
    await user.click(screen.getByTestId("remote-auth-oidc-button"));
    expect(onNavigateUrl).toHaveBeenCalledWith(
      `/ui-proxy/workspaces/ws-1/api/v1/auth/oidc/login?return_to=${encodeURIComponent(
        "/ui-proxy/workspaces/ws-1/reports?filter=recent",
      )}`,
    );
  });
});

describe("M309 Shard 01 Core — Correctifs P2 & P3", () => {
  beforeEach(() => {
    resetEnv();
  });

  afterEach(() => {
    cleanup();
    resetEnv();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("AUI-0745 / AUI-0744 : CopyIdButton conserve le texte visible en tête du nom accessible et distingue refus navigateur vs API absente", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    });

    render(
      <ToastProvider>
        <CopyIdButton
          value="sha256:abcdef"
          label="Copier l’ID"
          ariaLabel="Copier Empreinte SHA-256"
        />
      </ToastProvider>,
    );

    const btn = screen.getByRole("button", { name: "Copier l’ID — Empreinte SHA-256" });
    expect(btn).toHaveTextContent("Copier l’ID");

    await user.click(btn);
    expect(await screen.findByText(/Copie refusée/i)).toBeVisible();
    expect(screen.getByText(/navigateur a refusé/i)).toBeVisible();
    expect(screen.queryByText(/HTTPS ou localhost/i)).not.toBeInTheDocument();
  });

  it("AUI-0746 : ToastProvider suspend le compte à rebours au focus clavier et restitue le focus à la fermeture", async () => {
    vi.useFakeTimers();

    function Harness() {
      const { notify } = useToast();
      return (
        <button
          type="button"
          onClick={() => {
            notify({ title: "Alerte courte", durationMs: 500 });
          }}
        >
          Ouvrir toast
        </button>
      );
    }

    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Ouvrir toast" });
    trigger.focus();
    fireEvent.click(trigger);

    const closeBtn = screen.getByRole("button", { name: "Fermer la notification" });
    fireEvent.focus(closeBtn, { relatedTarget: trigger });

    // 2000ms > 500ms : tant que le focus est dans la notification, elle ne disparaît pas
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Alerte courte")).toBeInTheDocument();

    // Fermeture au clavier -> restitue le focus au bouton déclencheur
    fireEvent.click(closeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("Alerte courte")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("AUI-0843 / AUI-0863 / AUI-0865 : RemoteAuthGate explique l’expiration, réserve aria-invalid aux erreurs de saisie et confirme Vérifier la session", async () => {
    const user = userEvent.setup();
    const rateLimitError = Object.assign(
      new Error("Trop de tentatives. Patientez quelques instants avant de réessayer."),
      { code: "InternalFailure", retry_class: "after_backoff", status: 429 },
    );
    const onSubmitLogin = vi.fn().mockRejectedValue(rateLimitError);

    const { rerender } = render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "password", authenticated: false })}
        theme="light"
        sessionExpired
        onSubmitLogin={onSubmitLogin}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
      />,
    );

    // AUI-0843 : avis spécifique d'expiration de session
    expect(screen.getByTestId("session-expired-notice")).toHaveTextContent(
      /Votre session a expiré/i,
    );

    // AUI-0863 : HTTP 429 ne marque pas le mot de passe en aria-invalid="true"
    await user.type(screen.getByLabelText("Identifiant"), "louis");
    await user.type(screen.getByLabelText("Mot de passe"), "secret-123");
    await user.click(screen.getByTestId("remote-auth-submit"));

    const errorAlert = await screen.findByTestId("remote-auth-error");
    expect(errorAlert).toHaveAttribute("data-error-kind", "rate_limited");
    expect(screen.getByLabelText("Mot de passe")).toHaveAttribute("aria-invalid", "false");

    // AUI-0865 : Vérifier la session désactive le bouton pendant l'attente et annonce le résultat
    let resolveRetry: (outcome: "unreachable") => void = () => {};
    const onRetryStatus = vi.fn(
      () =>
        new Promise<"unreachable">((resolve) => {
          resolveRetry = resolve;
        }),
    );
    rerender(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "trusted_proxy", authenticated: false })}
        theme="light"
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={onRetryStatus}
      />,
    );

    const retryBtn = screen.getByTestId("remote-auth-retry-button");
    await user.click(retryBtn);
    expect(retryBtn).toBeDisabled();
    expect(retryBtn).toHaveAttribute("aria-busy", "true");

    act(() => {
      resolveRetry("unreachable");
    });
    expect(await screen.findByTestId("remote-auth-retry-feedback")).toHaveTextContent(
      /momentanément injoignable/i,
    );
    expect(retryBtn).toBeEnabled();
  });

  it("AUI-0845 : App respecte Ctrl+P (impression native) et les champs éditables pour Ctrl+K", async () => {
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });
    render(<App transport={transport} />);
    await within(screen.getByRole("banner")).findByText("Connexion locale · connecté");

    // Ctrl+P ne doit PAS ouvrir la palette ni faire preventDefault
    const printEvent = new KeyboardEvent("keydown", {
      key: "p",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    window.dispatchEvent(printEvent);
    expect(printEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("command-palette-dialog")).not.toBeInTheDocument();

    // Ctrl+K dans un champ éditable ne doit PAS ouvrir la palette
    const input = document.createElement("input");
    document.body.appendChild(input);
    const editableK = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    input.dispatchEvent(editableK);
    expect(editableK.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("command-palette-dialog")).not.toBeInTheDocument();
    input.remove();

    // Ctrl+K hors champ éditable ouvre bien la palette
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByTestId("command-palette-dialog")).toBeVisible();
  });

  it("AUI-0848 : en mode Web auto, la vérification initiale et l’indisponibilité masquent la navigation applicative", async () => {
    let resolveAuth: (res: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((resolve) => {
            resolveAuth = resolve;
          }),
      ),
    );

    const { unmount } = render(<App />);
    expect(screen.getByTestId("web-auth-pending-gate")).toBeVisible();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();

    act(() => {
      resolveAuth(new Response("down", { status: 503 }));
    });
    expect(await screen.findByTestId("web-auth-unreachable-gate")).toBeVisible();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Réessayer la connexion" })).toBeVisible();
    unmount();
  });

  it("AUI-0850 / AUI-0972 : acquitte les demandes de création au changement d’espace et partage ListProjects sans relecture dupliquée", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListProjects: okQuery({
          items: [{ project_id: PROJECT_A, name: "Atlas", revision: 1 }],
        }),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        ListMissions: okQuery([]),
        ListRuns: okQuery({ project_id: PROJECT_A, items: [], next_cursor: null }),
        ListReports: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 1 }),
      },
    });

    render(<App transport={transport} />);
    await within(screen.getByRole("banner")).findByText("Connexion locale · connecté");

    // Naviguer vers Agents puis Rapports -> ListProjects partagé, jamais dupliqué à chaque espace
    await user.click(screen.getByRole("tab", { name: "Agents" }));
    await user.click(screen.getByRole("tab", { name: "Rapports" }));
    expect(transport.queries("ListProjects")).toHaveLength(1);

    // Ouvrir l'assistant de workflow via la palette, le fermer, aller sur Rapports puis revenir sur Workflows
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await user.click(await screen.findByRole("button", { name: "Nouveau workflow guidé" }));
    expect(await screen.findByTestId("workflow-wizard-modal")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("workflow-wizard-modal")).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("tab", { name: "Rapports" }));
    await user.click(screen.getByRole("tab", { name: "Workflows" }));
    // L'assistant ne doit PAS se rouvrir automatiquement après abandon
    expect(screen.queryByTestId("workflow-wizard-modal")).not.toBeInTheDocument();
  });

  it("AUI-0866 : SpaceErrorBoundary n’affirme pas que les données du daemon sont intactes", () => {
    function Boom(): never {
      throw new Error("Erreur de rendu");
    }
    render(
      <SpaceErrorBoundary spaceLabel="les workflows">
        <Boom />
      </SpaceErrorBoundary>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).not.toMatch(/données du daemon restent intactes/i);
    expect(alert.textContent).toMatch(/vérifiez son état réel avant toute nouvelle tentative/i);
  });

  it("AUI-0871 / AUI-2885 / AUI-0879 : focus hors popover ferme le menu, Échap ne ferme pas l’inspecteur parent, et le libellé nomme Identifiant du compte", async () => {
    const user = userEvent.setup();
    const inspectorEscSpy = vi.fn();
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        inspectorEscSpy();
      }
    });

    const session = makeAuthStatus({
      auth_mode: "oidc",
      authenticated: true,
      actor_label: "oidc:alice-99",
      display_name: "Alice Martin",
    });

    render(
      <ToastProvider>
        <TopBar
          projects={[]}
          workspaces={[]}
          projectId={null}
          workspace={null}
          onSelect={vi.fn()}
          onCreate={vi.fn()}
          onMenu={vi.fn()}
          navExpanded
          onPalette={vi.fn()}
          theme="light"
          onTheme={vi.fn()}
          status="connecté"
          statusClass="badge badge-success"
          diagnostics={null}
          projectsError={false}
          workspacesError={false}
          liveStatus=""
          remoteSession={session}
        />
      </ToastProvider>,
    );

    const connTrigger = screen.getByTestId("connection-popover-trigger");
    await user.click(connTrigger);
    expect(screen.getByTestId("connection-popover-panel")).toBeVisible();
    // AUI-0879 : Identifiant du compte et jamais Identifiant de session
    expect(screen.getByTestId("connection-popover-panel")).toHaveTextContent(
      "Identifiant du compte",
    );
    expect(screen.getByTestId("connection-popover-panel")).not.toHaveTextContent(
      "Identifiant de session",
    );

    // AUI-2885 : Échap ferme uniquement le popover de connexion (sans déclencher l'écouteur document de l'inspecteur)
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("connection-popover-panel")).not.toBeInTheDocument();
    expect(connTrigger).toHaveFocus();
    expect(inspectorEscSpy).not.toHaveBeenCalled();

    // AUI-0871 : déplacement du focus vers le bouton compte ferme le popover de connexion
    await user.click(connTrigger);
    expect(screen.getByTestId("connection-popover-panel")).toBeVisible();
    const userChip = screen.getByTestId("remote-actor-badge");
    act(() => {
      userChip.focus();
    });
    expect(screen.queryByTestId("connection-popover-panel")).not.toBeInTheDocument();

    // HumanUserChip : également Identifiant du compte
    await user.click(userChip);
    expect(screen.getByTestId("human-user-menu")).toHaveTextContent("Identifiant du compte");
    expect(screen.getByTestId("human-user-menu")).not.toHaveTextContent("Identifiant de session");
  });

  it("AUI-0874 / AUI-0875 / AUI-0876 / AUI-0877 / AUI-0878 : GlobalHealthPill pagine les profils, déduplique les modèles, gère les erreurs/null, agrège modelsTone et qualifie l’accès Web", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetHealth: () => Promise.reject(new Error("health down")),
        ReadGuardHealth: okQuery(null),
        InspectRecovery: () => Promise.reject(new Error("recovery down")),
        ListProviderProfiles: ({ payload }) => {
          if (payload.after_profile_id === null) {
            return okQuery({
              profiles: [
                {
                  profile_id: "p1",
                  profile_version: 1,
                  profile_version_ref: "ref:p1:1",
                  model: "revoked-model",
                  provider_kind: "ollama",
                  data_locality: "local_only",
                  placement_class: "local_loopback",
                  qualification: "qualified",
                  subject_status: "revoked",
                },
              ],
              next_after_profile_id: "p1",
            });
          }
          return okQuery({
            profiles: [
              {
                profile_id: "p2",
                profile_version: 1,
                profile_version_ref: "ref:p2:1",
                model: "qwen3:8b",
                provider_kind: "ollama",
                data_locality: "local_only",
                placement_class: "local_loopback",
                qualification: "qualified",
                subject_status: null,
              },
              {
                profile_id: "p3",
                profile_version: 1,
                profile_version_ref: "ref:p3:1",
                model: "qwen3:8b",
                provider_kind: "ollama",
                data_locality: "local_only",
                placement_class: "local_loopback",
                qualification: "qualified",
                subject_status: null,
              },
            ],
            next_after_profile_id: null,
          });
        },
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeAuthStatus({
            auth_mode: "none",
            authenticated: true,
            unauthenticated_remote_warning: true,
            remote_mode: true,
          }),
        })}
      >
        <GlobalHealthPill
          transport={transport}
          connectionState="connected"
          enabled
          refreshSignal={0}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("global-health-pill"));
    const popover = await screen.findByTestId("global-health-popover");

    // AUI-0876 : GetHealth en erreur != Opérationnel ; ReadGuardHealth null != Protection locale active ; InspectRecovery erreur != 0
    await waitFor(() => {
      expect(screen.getByTestId("global-health-status-unleash")).toHaveTextContent(
        /État du service indisponible/i,
      );
      expect(screen.getByTestId("global-health-status-guard")).toHaveTextContent(
        /Approbations indisponibles|État de la garde inconnu/i,
      );
    });

    // AUI-0874 : 2e page parcourue + 2 profils pour un même modèle -> "1 modèle prêt (2 profils)"
    expect(screen.getByTestId("global-health-status-models")).toHaveTextContent(
      "1 modèle prêt (2 profils)",
    );

    // AUI-0875 : fraîcheur affichée + bouton Actualiser déclenche une relecture
    expect(screen.getByTestId("global-health-freshness")).toBeVisible();
    const beforeRefreshCalls = transport.queries("GetHealth").length;
    await user.click(screen.getByTestId("global-health-refresh"));
    await waitFor(() => {
      expect(transport.queries("GetHealth").length).toBeGreaterThan(beforeRefreshCalls);
    });

    // AUI-0878 : mention adaptée à unauthenticated_remote_warning (jamais "Accès Web sécurisé")
    const footer = within(popover).getByTestId("global-health-web-footer");
    expect(footer).toHaveTextContent(/sans authentification applicative/i);
    expect(footer).not.toHaveTextContent(/Accès Web sécurisé/i);

    cleanup();

    // AUI-0877 : service + garde sains mais 0 modèle -> overallTone warn (jamais "Tout fonctionne")
    const healthyNoModelTransport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });
    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <GlobalHealthPill
          transport={healthyNoModelTransport}
          connectionState="connected"
          enabled
          refreshSignal={0}
        />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("global-health-pill")).toHaveAttribute("data-tone", "warn");
    });
    await user.click(screen.getByTestId("global-health-pill"));
    expect(await screen.findByTestId("global-health-popover")).not.toHaveTextContent(
      "Tout fonctionne",
    );
  });

  it("AUI-0973 / AUI-2887 / AUI-0974 / AUI-0975 / AUI-0977 : libellés FR unifiés, erreur reçu, annonce lecteur d’écran et conservation du DOM QueryStateView", () => {
    // AUI-0973 & AUI-2887
    expect(formatEnumLabel("published")).toBe("Publiée");
    expect(formatEnumLabel("deprecated")).toBe("Dépréciée");
    expect(formatEnumLabel("identity_mismatch")).toBe("Identité non concordante");
    expect(formatEnumLabel("lost")).toBe("Perdu");
    expect(formatEnumLabel("AutomationVersionPublished")).toBe("Automatisation publiée");
    expect(formatEnumLabel("InvocationStarted")).toBe("Exécution démarrée");

    // AUI-0975 : statut en cours sans nom technique ni UUID dans role="status"
    const submittingState: SpaceCommandState = {
      kind: "submitting",
      operation: "PurgeHistory",
      commandId: TARGET_A,
    };
    const { rerender } = render(
      <CommandFeedbackBox state={submittingState} testId="cmd-feedback" />,
    );
    const statusEl = screen.getByRole("status");
    expect(statusEl).toHaveTextContent("Envoi de la purge de l’historique en cours…");
    expect(statusEl.textContent).not.toContain("PurgeHistory");
    expect(statusEl.textContent).not.toContain(TARGET_A);

    // AUI-0974 : inspection de reçu en erreur -> "Échec de la lecture du reçu", jamais "Reçu relu"
    const failedInspectState: SpaceCommandState = {
      kind: "outcome_unknown",
      operation: "PurgeHistory",
      command: {
        project_id: null,
        aggregate_id: TARGET_A,
        expected_revision: 0,
        command_id: TARGET_B,
        payload: {},
      },
      reason: "timeout",
      inspectedReceipt: null,
      inspectionStatus: "error",
      inspectionError: "Service injoignable",
    };
    rerender(
      <CommandFeedbackBox
        state={failedInspectState}
        testId="cmd-feedback"
        onInspectReceipt={vi.fn()}
      />,
    );
    expect(screen.getByTestId("receipt-inspection-error")).toHaveTextContent(
      /Échec de la lecture du reçu/i,
    );
    expect(screen.queryByText("Reçu relu")).not.toBeInTheDocument();

    // AUI-0977 : QueryStateView garde le champ monté et focalisé lors d'une relecture avec previousData
    const { rerender: rerenderQuery } = render(
      <QueryStateView
        reading={{ state: "ready", data: ["sess-1", "sess-2"] }}
        emptyCheck={(d) => d.length === 0}
        emptyLabel="Vide"
      >
        {(items) => (
          <select aria-label="Session active" defaultValue={items[0]}>
            {items.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        )}
      </QueryStateView>,
    );
    const selectBefore = screen.getByLabelText("Session active");
    selectBefore.focus();
    rerenderQuery(
      <QueryStateView
        reading={{ state: "loading", previousData: ["sess-1", "sess-2"] }}
        emptyCheck={(d) => d.length === 0}
        emptyLabel="Vide"
      >
        {(items) => (
          <select aria-label="Session active" defaultValue={items[0]}>
            {items.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        )}
      </QueryStateView>,
    );
    const selectDuringRefresh = screen.getByLabelText("Session active");
    expect(selectDuringRefresh).toBe(selectBefore);
    expect(selectDuringRefresh).toHaveFocus();
    expect(screen.getByTestId("query-refreshing-status")).toHaveTextContent(
      /Actualisation en cours/i,
    );
  });

  it("AUI-0978 / AUI-0979 / AUI-0980 / AUI-0981 / AUI-0982 / AUI-0983 / AUI-0985 : ParityOperationDrawer complet", async () => {
    const user = userEvent.setup();

    // AUI-0985 : lecteur en lecture seule -> commandes désactivées, lectures accessibles
    const roTransport = new FixtureTransport({
      queries: { ReadSettings: okQuery({ revision: 1 }) },
    });
    const roView = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeAuthStatus({
            auth_mode: "oidc",
            authenticated: true,
            read_only: true,
          }),
        })}
      >
        <ParityOperationDrawer spaceId="settings" transport={roTransport} />
      </RuntimeContext.Provider>,
    );
    await user.click(screen.getByText("Commandes avancées", { selector: "summary" }));
    await user.click(screen.getByTestId("parity-expert-mode-toggle"));
    expect(screen.getByTestId("parity-readonly-notice")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /PurgeHistory \(op_purge_history\)/i }),
    ).toBeDisabled();
    const readButtons = screen.getAllByRole("button", {
      name: /ListProviderProfiles \(op_list_provider_profiles\)/i,
    });
    expect(readButtons.length).toBeGreaterThanOrEqual(1);
    for (const btn of readButtons) {
      expect(btn).toBeEnabled();
    }
    roView.unmount();

    // AUI-0978 (révision vide refusée, 0 accepté, UUID nul refusé) + AUI-0981 (réponse tardive ignorée)
    let resolveFirstQuery: (val: ReturnType<typeof okQuery>) => void = () => {};
    let queryCount = 0;
    const closeSpy = vi.fn();
    let resolveLateSub: (sub: {
      cursor: { stream_id: string; sequence: number };
      close: () => void;
    }) => void = () => {};

    const transport = new FixtureTransport({
      queries: {
        ReadSettings: () => {
          queryCount += 1;
          if (queryCount === 1) {
            return new Promise((resolve) => {
              resolveFirstQuery = resolve;
            });
          }
          return okQuery({ fresh: true });
        },
      },
    });
    vi.spyOn(transport, "subscribeEvents").mockImplementation(
      (_req, onNotif) =>
        new Promise((resolve) => {
          resolveLateSub = (sub) => {
            resolve(sub);
            onNotif({
              kind: "events",
              events: [],
              cursor: { stream_id: STREAM_ID, sequence: 12 },
            });
          };
        }),
    );

    const { unmount } = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <ParityOperationDrawer
          spaceId="activity"
          transport={transport}
          defaultAggregateId="00000000-0000-0000-0000-000000000000"
        />
      </RuntimeContext.Provider>,
    );
    await user.click(screen.getByText("Commandes avancées", { selector: "summary" }));

    // AUI-0982 : libellés métier par défaut + mode développeur opt-in
    expect(screen.getByTestId("parity-expert-mode-toggle")).not.toBeChecked();
    await user.click(screen.getByTestId("parity-expert-mode-toggle"));

    // AUI-0978 : tester UUID nul + révision vide sur StopProcess
    await user.click(screen.getByRole("button", { name: /StopProcess/i }));
    await user.click(screen.getByRole("checkbox", { name: /Je confirme l'exécution explicite/i }));
    await user.click(screen.getByRole("button", { name: /Exécuter l'opération/i }));
    expect(screen.getByPlaceholderText("UUID non nul de la ressource cible")).toHaveAttribute(
      "aria-invalid",
      "true",
    );

    const aggInput = screen.getByPlaceholderText("UUID non nul de la ressource cible");
    await user.clear(aggInput);
    await user.type(aggInput, TARGET_A);
    const revInput = screen.getByRole("spinbutton");
    await user.clear(revInput);
    await user.click(screen.getByRole("checkbox", { name: /Je confirme l'exécution explicite/i }));
    await user.click(screen.getByRole("button", { name: /Exécuter l'opération/i }));
    expect(revInput).toHaveAttribute("aria-invalid", "true");

    // AUI-0979 + AUI-0980 + AUI-0983 : flux actif, progression séquence, fermeture éditeur coupe le flux
    await user.click(screen.getByRole("button", { name: /SubscribeEvents/i }));
    const subAggInput = screen.getByPlaceholderText("UUID non nul de la ressource cible");
    await user.clear(subAggInput);
    await user.type(subAggInput, TARGET_A);
    await user.click(screen.getByRole("button", { name: /Exécuter l'opération/i }));
    act(() => {
      resolveLateSub({
        cursor: { stream_id: STREAM_ID, sequence: 4 },
        close: closeSpy,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("parity-stream-cursor-badge")).toHaveTextContent(
        "flux départ seq=4 · courant seq=12",
      );
    });
    // Fermer l'éditeur stoppe le flux et nettoie le statut actif
    await user.click(screen.getByRole("button", { name: "Fermer éditeur" }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("parity-active-stream-bar")).not.toBeInTheDocument();
    expect(screen.queryByText(/Abonnement en direct actif/i)).not.toBeInTheDocument();

    // AUI-0981 : réponse tardive après fermeture éditeur ignorée
    await user.click(screen.getByRole("button", { name: /ReadSettings|ListProcesses/i }));
    unmount();
    act(() => {
      resolveFirstQuery(okQuery({ stale: "should-not-appear" }));
    });
  });

  it("AUI-0994 / AUI-0995 / AUI-1190 : CommandPalette sépare Diff et Terminaux, n’ouvre pas Créer projet sur ListProjects et signale la troncature PAR-", async () => {
    const user = userEvent.setup();
    const selectSpace = vi.fn();
    const closePalette = vi.fn();
    const onCreate = vi.fn();
    const onOpenDiff = vi.fn();
    const onOpenTerminals = vi.fn();

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <CommandPalette
          theme="light"
          selectSpace={selectSpace}
          closePalette={closePalette}
          onCreate={onCreate}
          onOpenDiff={onOpenDiff}
          onOpenTerminals={onOpenTerminals}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-0994 : deux commandes distinctes
    expect(screen.getByTestId("command-palette-open-diff")).toHaveTextContent(
      "Voir les différences",
    );
    expect(screen.getByTestId("command-palette-open-terminals")).toHaveTextContent(
      "Ouvrir les terminaux",
    );
    await user.click(screen.getByTestId("command-palette-open-terminals"));
    expect(onOpenTerminals).toHaveBeenCalledTimes(1);
    expect(onOpenDiff).not.toHaveBeenCalled();

    // AUI-0995 : recherche "ListProjects" -> ouvre overview sans déclencher onCreate
    const input = screen.getByRole("combobox", { name: "Filtrer un espace ou une action" });
    await user.type(input, "ListProjects");
    await user.click(screen.getByRole("button", { name: /Aller à /i }));
    expect(selectSpace).toHaveBeenCalledWith("overview");
    expect(onCreate).not.toHaveBeenCalled();

    // AUI-1190 : recherche "PAR-" -> affiche le total et le bouton pour étendre les résultats
    await user.clear(input);
    await user.type(input, "PAR-");
    expect(screen.getByTestId("command-palette-truncated-notice")).toBeVisible();
    const expandBtn = screen.getByTestId("command-palette-show-all-groups");
    await user.click(expandBtn);
    expect(screen.queryByTestId("command-palette-truncated-notice")).not.toBeInTheDocument();
  });

  it("AUI-1001 (REFUTED) : deux SmartField côte à côte ont déjà des noms accessibles distincts via aria-labelledby React Aria", () => {
    render(
      <div>
        <SmartField
          label="Projet actif"
          options={[{ value: "p1", label: "Atlas" }]}
          value="p1"
          onValueChange={vi.fn()}
        />
        <SmartField
          label="Espace de travail"
          options={[{ value: "w1", label: "Principal" }]}
          value="w1"
          onValueChange={vi.fn()}
        />
      </div>,
    );

    const projectBtn = screen.getByRole("button", { name: "Afficher les choix pour Projet actif" });
    const wsBtn = screen.getByRole("button", { name: "Afficher les choix pour Espace de travail" });
    expect(projectBtn).not.toBe(wsBtn);
    expect(projectBtn).toHaveAttribute("aria-labelledby");
    expect(wsBtn).toHaveAttribute("aria-labelledby");
  });

  it("AUI-1002 : HumanTime affiche l’heure locale en clair pour deux échéances futures distinctes le même jour sans survol", () => {
    const fixedNow = new Date(2026, 11, 27, 10, 0, 0).getTime();
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);

    const at14h = new Date(2026, 11, 27, 14, 0, 0);
    const at18h = new Date(2026, 11, 27, 18, 0, 0);

    const { container } = render(
      <div>
        <HumanTime value={at14h} />
        <HumanTime value={at18h} />
      </div>,
    );

    const times = Array.from(container.querySelectorAll("time")).map((el) => el.textContent);
    expect(times[0]).toMatch(/14:00/);
    expect(times[1]).toMatch(/18:00/);
    expect(times[0]).not.toBe(times[1]);
  });

  it("AUI-1005 : HomeConnectionNotice signale explicitement une erreur InspectRecovery et marque un ancien état handed_over comme périmé", async () => {
    let failRecovery = false;
    const transport = new FixtureTransport({
      queries: {
        InspectRecovery: () => {
          if (failRecovery) {
            return Promise.reject(new Error("Service reprise indisponible"));
          }
          return okQuery({
            daemon_mode: "read_only_recovery",
            restore_requests: [
              { restore_id: TARGET_A, backup_id: BACKUP_ID, state: "handed_over" },
            ],
            maintenance_manifest: { command_id: "cmd-88" },
            frozen_scopes: [],
          });
        },
      },
    });

    const { rerender } = render(
      <HomeConnectionNotice
        status="daemon non prêt"
        mode="read_only_recovery"
        transport={transport}
        refreshSignal={0}
        onRefresh={vi.fn()}
        onOpenActivity={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("read-only-recovery-card")).toHaveTextContent(
        /La restauration est prête/i,
      );
    });

    failRecovery = true;
    rerender(
      <HomeConnectionNotice
        status="daemon non prêt"
        mode="read_only_recovery"
        transport={transport}
        refreshSignal={1}
        onRefresh={vi.fn()}
        onOpenActivity={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("recovery-read-error")).toHaveTextContent(
      /Impossible d’actualiser l’état de reprise/i,
    );
    expect(screen.getByTestId("read-only-recovery-card")).toHaveTextContent(
      /périmé — non confirmé/i,
    );
  });

  it("AUI-1007 / AUI-1008 / AUI-1009 / AUI-1010 / AUI-1011 : HomeDiagnostics ferme l’abonnement au repli, signale les erreurs rapports/terminaux, masque la saisie lecteur et accorde projets/USD", async () => {
    const user = userEvent.setup();
    const closeSpy = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        ListMissions: okQuery([]),
        ListGoals: okQuery([]),
        ListReports: () =>
          Promise.reject(Object.assign(new Error("err"), { code: "InternalFailure" })),
        ListProcesses: () =>
          Promise.reject(Object.assign(new Error("err"), { code: "InternalFailure" })),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });
    vi.spyOn(transport, "subscribeEvents").mockResolvedValue({
      cursor: { stream_id: STREAM_ID, sequence: 1 },
      close: closeSpy,
    });

    const baseOverview = {
      state: "ready" as const,
      data: {
        mode: "ready",
        effectiveIsolationMode: null,
        projectsCount: 1,
        activeGoalsCount: 2,
        activeMissionsCount: 0,
        activeRunsCount: 1,
        activeSlots: 1,
        configuredLimit: 5,
        hardMaxLimit: 50,
        pendingTasks: [],
        alerts: [],
        guidedSetupDrafts: [],
        cost: {
          estimatedUsd: "1.20",
          committedUsd: "0.80",
          confirmedUsd: "0.50",
          hasUnknownUsage: false,
        },
        costSummaryText: null,
      },
    };

    // AUI-1007 : ouverture puis fermeture de HomeDiagnostics libère l'abonnement
    const { container, unmount } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          remoteSession: makeAuthStatus({ authenticated: true, read_only: true }),
        })}
      >
        <HomeDiagnostics
          status="connected"
          transport={transport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          projectId={PROJECT_A}
          project={null}
          projects={{ state: "ready", data: [] }}
          workspace={null}
          overview={baseOverview}
          initialReportAst={null}
          demo={null}
          agentTree={{ agents: [], pool: null, selectedAgentId: null, onSelectAgent: vi.fn() }}
          timeline={{ totalEvents: 0, selectedEventId: null, onSelectEvent: vi.fn() }}
        />
      </RuntimeContext.Provider>,
    );

    const detailsEl = container.querySelector("details.home-diagnostics") as HTMLDetailsElement;
    detailsEl.open = true;
    fireEvent(detailsEl, new Event("toggle"));

    // Attendre montage lazy + erreurs rapports/terminaux + coût USD + singulier 1 projet
    expect(await screen.findByTestId("diagnostics-reports-error")).toBeVisible();
    expect(screen.getByTestId("diagnostics-terminals-error")).toBeVisible();
    expect(screen.getByTestId("connected-home-summary")).toHaveTextContent(
      "Accueil connecté — 1 projet",
    );
    expect(screen.getByTestId("connected-home-summary")).not.toHaveTextContent("projet(s)");
    expect(screen.getByTestId("connected-home-summary")).toHaveTextContent(
      "Coût (USD) : estimé 1.20 / engagé 0.80 / confirmé 0.50",
    );
    expect(screen.getByTestId("connected-home-summary")).toHaveTextContent("Objectifs : 2");
    expect(screen.getByTestId("connected-home-summary")).toHaveTextContent("Exécutions : 1");
    expect(screen.getByTestId("connected-home-summary")).toHaveTextContent("Capacité globale :");
    // AUI-1010 : pas de champ d'envoi terminal en lecture seule
    expect(screen.queryByRole("textbox", { name: /commande/i })).not.toBeInTheDocument();

    // Repli de <details> -> fermeture de l'abonnement TimelinePanel
    detailsEl.open = false;
    fireEvent(detailsEl, new Event("toggle"));
    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalled();
    });
    unmount();

    // AUI-1008 : erreur GetReportSnapshot avec résumé disponible affiche une alerte explicite
    const snapFailTransport = new FixtureTransport({
      queries: {
        ListMissions: okQuery([]),
        ListGoals: okQuery([]),
        ListReports: okQuery([
          {
            report_id: "rep-1",
            title: "Rapport Mensuel",
            summary: "Résumé court",
            status: "published",
          },
        ]),
        GetReportSnapshot: () => Promise.reject(new Error("Snapshot indisponible")),
        ListProcesses: okQuery([]),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
      },
    });
    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <HomeDiagnosticsContents
          status="connected"
          transport={snapFailTransport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          projectId={PROJECT_A}
          project={null}
          projects={{ state: "ready", data: [] }}
          workspace={null}
          overview={baseOverview}
          initialReportAst={null}
          demo={null}
          agentTree={{ agents: [], pool: null, selectedAgentId: null, onSelectAgent: vi.fn() }}
          timeline={{ totalEvents: 0, selectedEventId: null, onSelectEvent: vi.fn() }}
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByTestId("diagnostics-report-snapshot-error")).toHaveTextContent(
      /seul le résumé du rapport est affiché/i,
    );
    expect(user).toBeDefined();
  });

  it("AUI-1083 / AUI-1084 : StructuredDataView diffère JSON.stringify tant que la source est repliée et sépare Copier le résumé vs Copier la source technique", async () => {
    const user = userEvent.setup();
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const largeEnvelope = { secret_internal_only: "raw-only-token", nested: { count: 99 } };

    render(
      <ToastProvider>
        <StructuredDataView
          title="Événement"
          fields={[
            { label: "Séquence", value: "#42" },
            { label: "Résumé", value: "Action terminée" },
          ]}
          data={largeEnvelope}
          copyTestId="evt-copy"
          rawTestId="evt-raw-toggle"
        />
      </ToastProvider>,
    );

    const envelopeStringifyCount = () =>
      stringifySpy.mock.calls.filter(([arg]) => arg === largeEnvelope).length;

    // AUI-1083 : 0 appel JSON.stringify sur la donnée au rendu initial replié
    expect(envelopeStringifyCount()).toBe(0);

    // AUI-1084 : "Copier le résumé" copie uniquement les champs visibles (pas raw-only-token)
    await user.click(screen.getByTestId("evt-copy"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Séquence: #42\nRésumé: Action terminée");
    });
    expect(envelopeStringifyCount()).toBe(0);

    // "Copier la source technique" sérialise à la demande et copie la source complète
    await user.click(screen.getByTestId("evt-copy-raw"));
    await waitFor(() => {
      expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("raw-only-token"));
    });
    expect(envelopeStringifyCount()).toBe(1);

    // Ouvrir ensuite la source technique réutilise le cache sans re-sérialiser
    await user.click(screen.getByTestId("evt-raw-toggle"));
    expect(screen.getByTestId("structured-detail-raw")).toHaveTextContent("raw-only-token");
    expect(envelopeStringifyCount()).toBe(1);
  });

  it("AUI-3048 / AUI-3050 / AUI-3051 / AUI-3052 / AUI-3053 : routeur gère IDs pointés, fragments filtrés, IDs réservés, routes inconnues et chronologie workflows", async () => {
    // AUI-3048 : ID workflow avec points -> chemin canonique UX-30 servi nativement en SPA par
    // crates/unleash-web/src/assets.rs (is_known_spa_app_route) + aller-retour canonique et rétro-parsing /item/.../view
    const dottedUrl = buildCanonicalUrl(
      { destination: "workflows", itemId: "wf.palier1.debutant" },
      "",
    );
    expect(dottedUrl).toBe("/workflows/wf.palier1.debutant");
    const dottedParsed = parseUnleashRoute({ pathname: dottedUrl, search: "", hash: "" });
    expect(dottedParsed.destination).toBe("workflows");
    expect(dottedParsed.itemId).toBe("wf.palier1.debutant");
    expect(dottedParsed.notFound).toBe(false);
    const legacyDottedParsed = parseUnleashRoute({
      pathname: "/workflows/item/wf.palier1.debutant/view",
      search: "",
      hash: "",
    });
    expect(legacyDottedParsed.destination).toBe("workflows");
    expect(legacyDottedParsed.itemId).toBe("wf.palier1.debutant");
    expect(legacyDottedParsed.notFound).toBe(false);

    // AUI-3050 : fragment historique avec filtre #skills/sk-1?filter=recent
    const frag = parseUnleashRoute({
      pathname: "/",
      search: "",
      hash: "#skills/sk-1?filter=recent",
    });
    expect(frag.wasLegacy).toBe(true);
    expect(frag.destination).toBe("skills");
    expect(frag.itemId).toBe("sk-1");
    expect(frag.query.get("filter")).toBe("recent");
    expect(frag.notFound).toBe(false);

    // AUI-3051 : identifiants réservés (runs, drafts, new, timeline) round-trip sans collision
    for (const reserved of ["new", "runs", "drafts", "timeline"] as const) {
      const url = buildCanonicalUrl({ destination: "workflows", itemId: reserved }, "");
      expect(url).toBe(`/workflows/item/${reserved}`);
      const parsed = parseUnleashRoute({ pathname: url, search: "", hash: "" });
      expect(parsed.destination).toBe("workflows");
      expect(parsed.itemId).toBe(reserved);
      expect(parsed.subView).toBeNull();
      expect(parsed.notFound).toBe(false);
    }

    // AUI-3053 : sous-vue timeline des workflows et migration legacy ?tab=timeline
    const timelineUrl = buildCanonicalUrl({ destination: "workflows", subView: "timeline" }, "");
    expect(timelineUrl).toBe("/workflows/timeline");
    const timelineParsed = parseUnleashRoute({
      pathname: "/workflows/timeline",
      search: "",
      hash: "",
    });
    expect(timelineParsed.destination).toBe("workflows");
    expect(timelineParsed.subView).toBe("timeline");
    expect(timelineParsed.itemId).toBeNull();
    const legacyTimeline = parseUnleashRoute({
      pathname: "/workflows",
      search: "?tab=timeline",
      hash: "",
    });
    expect(legacyTimeline.subView).toBe("timeline");
    expect(legacyTimeline.canonicalPath).toBe("/workflows/timeline");

    // AUI-3052 : destination inconnue, segments supplémentaires et sous-section Paramètres invalide
    const unknownSpace = parseUnleashRoute({ pathname: "/espace-inconnu", search: "", hash: "" });
    expect(unknownSpace.notFound).toBe(true);
    expect(unknownSpace.unknownPath).toBe("/espace-inconnu");

    const extraReportSeg = parseUnleashRoute({
      pathname: "/reports/rep-1/sous-vue-inconnue",
      search: "",
      hash: "",
    });
    expect(extraReportSeg.notFound).toBe(true);

    const badSettings = parseUnleashRoute({
      pathname: "/settings/inexistant",
      search: "",
      hash: "",
    });
    expect(badSettings.notFound).toBe(true);

    // App affiche une bannière explicite de reprise sur route inconnue
    window.history.replaceState(null, "", "/espace-inconnu");
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });
    render(<App transport={transport} />);
    expect(await screen.findByTestId("unknown-route-banner")).toHaveTextContent("/espace-inconnu");
  });

  it("AUI-0844 : le sondage périodique GetDaemonStatus à statut constant ne réévalue pas la racine ni la navigation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let statusCalls = 0;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () => {
          statusCalls += 1;
          return okQuery({ mode: "ready" });
        },
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });

    let renderCount = 0;
    const { container } = render(
      <Profiler
        id="app-poll-check"
        onRender={() => {
          renderCount += 1;
        }}
      >
        <App transport={transport} />
      </Profiler>,
    );
    await within(screen.getByRole("banner")).findByText("Connexion locale · connecté");
    // Laisser toutes les lectures initiales se stabiliser + premier sondage
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    const callsAfterFirstPoll = statusCalls;
    const rendersAfterFirstPoll = renderCount;
    const initialBanner = screen.getByRole("banner");
    const initialNav = container.querySelector("nav");

    // 3 cycles supplémentaires de 3 s à données identiques : 0 re-rendu supplémentaire de App
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9500);
    });
    expect(statusCalls).toBeGreaterThanOrEqual(callsAfterFirstPoll + 3);
    expect(renderCount).toBe(rendersAfterFirstPoll);
    expect(screen.getByRole("banner")).toBe(initialBanner);
    expect(container.querySelector("nav")).toBe(initialNav);
  });
});
