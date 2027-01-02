// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ActionInboxDrawer } from "../components/ActionInboxDrawer";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import {
  isWorkspaceScopedMultiTenant,
  RuntimeContext,
  type RuntimeContextValue,
} from "../ipc/runtimeContext";
import type { GuiQueryInput, OperationName, TransportAdapter } from "../ipc/types";
import type { DataWorkspaceScopeStatus, WebAuthStatus } from "../ipc/webBridge";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { MaintenanceSettings } from "../spaces/settings/MaintenanceSettings";
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";

const MULTI_TENANT_SCOPE: DataWorkspaceScopeStatus = {
  workspace_id: null,
  slug: "ws-alpha",
  label: "Alpha",
  allow_public_workspace_read: true,
  confined: false,
  authorized_workspaces: ["ws-alpha", "public"],
};

const OIDC_MULTI_TENANT_SESSION: WebAuthStatus = {
  auth_mode: "oidc",
  authenticated: true,
  actor_label: "oidc:alice",
  display_name: "Alice",
  csrf_token: "csrf-token",
  unauthenticated_remote_warning: false,
  remote_mode: true,
  secure_context_required_for_clipboard: true,
  capabilities: { secret_write_only: false, remote_oauth: false },
  data_workspace_scope: MULTI_TENANT_SCOPE,
};

const CONFINED_SCOPE: DataWorkspaceScopeStatus = {
  workspace_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  slug: "ws-rh",
  label: "Ressources Humaines",
  allow_public_workspace_read: true,
  confined: true,
  authorized_workspaces: [],
};

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: OIDC_MULTI_TENANT_SESSION,
    persistentWorkspace: null,
    dataWorkspaceScope: MULTI_TENANT_SCOPE,
    scribePublicUrl: null,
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
    ...overrides,
  };
}

type RecordedQuery = {
  readonly operation: OperationName;
  readonly projectId: string | null;
};

const ALWAYS_FORBIDDEN_OPS = new Set<OperationName>([
  "InspectRecovery",
  "ReadGuardHealth",
  "ReadPolicySummary",
  "ListConnectorAccounts",
  "GetAccountConnection",
  "GetBackupManifest",
]);

const UNSCOPED_FORBIDDEN_OPS = new Set<OperationName>([
  "ListProviderProfiles",
  "GetProviderProfile",
  "ReadSettings",
]);

function isForbiddenUnderMultiTenantScope(call: RecordedQuery): boolean {
  if (ALWAYS_FORBIDDEN_OPS.has(call.operation)) {
    return true;
  }
  return call.projectId === null && UNSCOPED_FORBIDDEN_OPS.has(call.operation);
}

function createRecordingTransport() {
  const calls: RecordedQuery[] = [];
  const executeQuery = vi.fn((operation: OperationName, input: GuiQueryInput) => {
    calls.push({ operation, projectId: input.project_id ?? null });
    switch (operation) {
      case "GetHealth":
        return Promise.resolve({
          result: { status: "healthy", mode: "ready", dead_letter_count: 0 },
        });
      case "GetDaemonStatus":
        return Promise.resolve({
          result: {
            authority_generation: "11111111-1111-4111-8111-111111111111",
            mode: "running",
            revision: 1,
          },
        });
      case "ListProjects":
        return Promise.resolve({ result: { projects: [] } });
      case "GetOverview":
        return Promise.resolve({
          result: {
            projects: [],
            active_runs: [],
            alerts: [],
            missions: [],
          },
        });
      case "ListMissions":
        return Promise.resolve({ result: { missions: [] } });
      case "ListAlerts":
        return Promise.resolve({ result: { alerts: [] } });
      case "ListRuns":
        return Promise.resolve({ result: { runs: [] } });
      case "ListProcesses":
        return Promise.resolve({ result: { processes: [] } });
      case "SearchEvents":
        return Promise.resolve({ result: { items: [], events: [] } });
      case "GetSecretReferenceStatus":
        return Promise.resolve({ result: { items: [] } });
      case "ListAssignments":
        return Promise.resolve({ result: { assignments: [] } });
      case "ReadGuardHealth":
        return Promise.resolve({ result: { guard_mode: "guard_required", status: "healthy" } });
      case "ReadPolicySummary":
        return Promise.resolve({
          result: {
            effective_isolation_mode: "strict",
            active_suspensions_count: 0,
            active_revocations_count: 0,
          },
        });
      case "InspectRecovery":
        return Promise.resolve({ result: { items: [] } });
      default:
        return Promise.resolve({ result: {} });
    }
  });

  const transport: TransportAdapter = {
    executeQuery: executeQuery as unknown as TransportAdapter["executeQuery"],
    submitCommand: vi.fn(),
    subscribeEvents: vi.fn(() =>
      Promise.resolve({
        cursor: { stream_id: "test-stream", sequence: 0 },
        close: () => {},
      }),
    ),
    renderMarkdownAst: vi.fn(),
    listExposedOperations: vi.fn(() => Promise.resolve([])),
  };

  return { transport, calls, executeQuery };
}

describe("M343 (#120) — isolation GUI des catalogues d'instance en session Web OIDC multi-tenant", () => {
  it("detecte exactement les sessions Web multi-tenant scopées par workspace via isWorkspaceScopedMultiTenant", () => {
    expect(isWorkspaceScopedMultiTenant(makeRuntime())).toBe(true);
    expect(
      isWorkspaceScopedMultiTenant(
        makeRuntime({
          dataWorkspaceScope: null,
          remoteSession: OIDC_MULTI_TENANT_SESSION,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkspaceScopedMultiTenant(
        makeRuntime({
          remoteSession: {
            ...OIDC_MULTI_TENANT_SESSION,
            auth_mode: "persistent_confined_ui",
            data_workspace_scope: CONFINED_SCOPE,
          },
          dataWorkspaceScope: CONFINED_SCOPE,
        }),
      ),
    ).toBe(false);
    expect(
      isWorkspaceScopedMultiTenant(
        makeRuntime({
          runtimeMode: "tauri",
          remoteSession: null,
          dataWorkspaceScope: null,
        }),
      ),
    ).toBe(false);
    expect(
      isWorkspaceScopedMultiTenant(
        makeRuntime({
          runtimeMode: "demo",
        }),
      ),
    ).toBe(false);
    expect(
      isWorkspaceScopedMultiTenant(
        makeRuntime({
          remoteSession: { ...OIDC_MULTI_TENANT_SESSION, data_workspace_scope: null },
          dataWorkspaceScope: null,
        }),
      ),
    ).toBe(false);
  });

  it("GlobalHealthPill ne declenche aucune requete interdite d'instance en mode multi-tenant", async () => {
    const { transport, calls } = createRecordingTransport();
    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <GlobalHealthPill
          transport={transport}
          connectionState="connected"
          enabled={true}
          refreshSignal={0}
        />
      </RuntimeContext.Provider>,
    );

    await waitFor(() => {
      expect(calls.some((c) => c.operation === "GetHealth")).toBe(true);
    });
    expect(calls.filter(isForbiddenUnderMultiTenantScope)).toEqual([]);
  });

  it("ActionInboxDrawer ne declenche pas InspectRecovery en mode multi-tenant", async () => {
    const { transport, calls } = createRecordingTransport();
    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ActionInboxDrawer transport={transport} projectId={null} enabled={true} />
      </RuntimeContext.Provider>,
    );

    await waitFor(() => {
      expect(calls.some((c) => c.operation === "ListAlerts")).toBe(true);
    });
    expect(calls.filter(isForbiddenUnderMultiTenantScope)).toEqual([]);
  });

  it("GuardSettings affiche la notice workspace-scoped sans interroger Guard/Policy/Recovery", async () => {
    const { transport, calls } = createRecordingTransport();
    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByTestId("guard-workspace-scope-notice")).toBeTruthy();
    expect(calls.filter(isForbiddenUnderMultiTenantScope)).toEqual([]);
  });

  it("BudgetSettings, MaintenanceSettings, BackupsPanel et ConnectorsSpace bloquent les lectures d'instance", async () => {
    const { transport, calls } = createRecordingTransport();
    const runtime = makeRuntime();

    render(
      <RuntimeContext.Provider value={runtime}>
        <BudgetSettings transport={transport} projectId={null} />
        <MaintenanceSettings transport={transport} projectId={null} />
        <BackupsPanel transport={transport} daemonReady={true} />
        <ConnectorsSpace transport={transport} projectId={null} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByTestId("budget-workspace-scope-notice")).toBeTruthy();
    expect(await screen.findByTestId("maintenance-workspace-scope-notice")).toBeTruthy();
    expect(await screen.findByTestId("backups-workspace-scope-notice")).toBeTruthy();
    expect(await screen.findByTestId("connectors-workspace-scope-notice")).toBeTruthy();
    expect(calls.filter(isForbiddenUnderMultiTenantScope)).toEqual([]);
  });

  it("ProviderProfilesPanel, ChatModelPicker, OverviewSpace et TerminalsSpace n'emettent aucun appel global interdit", async () => {
    const { transport, calls } = createRecordingTransport();
    const runtime = makeRuntime();

    render(
      <RuntimeContext.Provider value={runtime}>
        <ProviderProfilesPanel transport={transport} />
        <ChatModelPicker
          transport={transport}
          projectId={null}
          onConfigureModel={() => {}}
          onReference={() => {}}
          writeLocked={false}
          onSelection={() => {}}
          newConversation={true}
        />
        <OverviewSpace transport={transport} onNavigateSpace={() => {}} />
        <TerminalsSpace transport={transport} daemonReady={true} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByTestId("provider-profiles-workspace-scope-notice")).toBeTruthy();
    expect(await screen.findByTestId("terminals-recovery-workspace-scope-notice")).toBeTruthy();
    expect(calls.filter(isForbiddenUnderMultiTenantScope)).toEqual([]);
  });

  it("conserve les lectures d'administration sur un atelier dedie persistent_confined_ui (zero regression)", async () => {
    const { transport, calls } = createRecordingTransport();
    const confinedRuntime = makeRuntime({
      remoteSession: {
        ...OIDC_MULTI_TENANT_SESSION,
        auth_mode: "persistent_confined_ui",
        data_workspace_scope: CONFINED_SCOPE,
      },
      dataWorkspaceScope: CONFINED_SCOPE,
    });

    render(
      <RuntimeContext.Provider value={confinedRuntime}>
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );

    await waitFor(() => {
      expect(calls.some((c) => c.operation === "ReadGuardHealth")).toBe(true);
      expect(calls.some((c) => c.operation === "ReadPolicySummary")).toBe(true);
      expect(calls.some((c) => c.operation === "InspectRecovery")).toBe(true);
    });
  });
});
