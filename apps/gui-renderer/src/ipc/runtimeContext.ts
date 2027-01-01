// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import type {
  DataWorkspaceScopeStatus,
  PersistentWorkspaceStatus,
  WebAuthStatus,
} from "./webBridge";

export type AppRuntimeMode = "web" | "tauri" | "demo";

export type RuntimeContextValue = {
  readonly runtimeMode: AppRuntimeMode;
  readonly remoteSession: WebAuthStatus | null;
  readonly persistentWorkspace: PersistentWorkspaceStatus | null;
  readonly dataWorkspaceScope?: DataWorkspaceScopeStatus | null;
  readonly scribePublicUrl?: string | null;
  readonly allowLocalApiKeys: boolean;
  readonly hasNativeSecretChannel: boolean;
  readonly hasAifmConfigured: boolean;
  readonly localOnlyEnforced: boolean;
  readonly openrouterFreeOnly?: boolean;
  readonly sseConnected: boolean;
  readonly openProviderWizard: () => void;
  readonly openProviderSettings?: () => void;
  readonly openWorkflowWizard: () => void;
  readonly openQuickModelSwitch: () => void;
  readonly openSecurityGuard: () => void;
  readonly openDiffWorkspace: () => void;
  readonly openTerminalActivity: () => void;
};

const DEFAULT_RUNTIME_CONTEXT: RuntimeContextValue = {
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
  openProviderWizard: () => {},
  openProviderSettings: () => {},
  openWorkflowWizard: () => {},
  openQuickModelSwitch: () => {},
  openSecurityGuard: () => {},
  openDiffWorkspace: () => {},
  openTerminalActivity: () => {},
};

export const RuntimeContext = createContext<RuntimeContextValue>(DEFAULT_RUNTIME_CONTEXT);

export function useRuntimeContext(): RuntimeContextValue {
  return useContext(RuntimeContext);
}

/**
 * Retourne `true` pour une session Web OIDC/multi-tenant scopée par workspace
 * (distincte d'un atelier dédié `persistent_confined_ui`, du bureau Tauri et du mode démo).
 * Dans ce mode, le backend refuse fail-closed (`403`) les lectures de catalogues globaux
 * d'instance (`AUD-P5-UNLEASH-002`).
 */
export function isWorkspaceScopedMultiTenant(
  runtime: Pick<
    RuntimeContextValue,
    "runtimeMode" | "remoteSession" | "persistentWorkspace" | "dataWorkspaceScope"
  >,
): boolean {
  if (runtime.runtimeMode !== "web") {
    return false;
  }
  if (
    runtime.persistentWorkspace !== null ||
    runtime.remoteSession?.auth_mode === "persistent_confined_ui"
  ) {
    return false;
  }
  const scope = runtime.dataWorkspaceScope ?? runtime.remoteSession?.data_workspace_scope ?? null;
  if (scope === null || scope.confined) {
    return false;
  }
  return scope.slug.trim().length > 0 || scope.authorized_workspaces.length > 0;
}
