// SPDX-License-Identifier: Apache-2.0

import { Suspense, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { Skeleton } from "../components/Skeleton";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { TransportAdapter } from "../ipc/types";
import { ConnectorsSpace } from "./lazySpaces";
import { BackupsPanel } from "./terminals/BackupsPanel";
import { BudgetSettings } from "./settings/BudgetSettings";
import { DisplaySettings } from "./settings/DisplaySettings";
import { GuardSettings } from "./settings/GuardSettings";
import { MaintenanceSettings } from "./settings/MaintenanceSettings";
import { NativeSecretsSettings } from "./settings/NativeSecretsSettings";
import { SpaceSubNav } from "./shared";
import "../styles/settings-terminals.css";

const categories = [
  { id: "models", label: "Modèles IA" },
  { id: "security", label: "Sécurité & Garde" },
  { id: "capacity", label: "Budgets & Capacité" },
  { id: "system", label: "Système & Sauvegardes" },
] as const;

const enterpriseCategories = [
  { id: "models", label: "Modèles entreprise" },
  { id: "security", label: "Gouvernance AI-Guard" },
  { id: "system", label: "Affichage" },
] as const;

const securitySections = [
  { id: "guard_isolation", label: "Protection et approbations" },
  { id: "secrets", label: "Coffre de secrets" },
  { id: "connectors", label: "Connecteurs" },
] as const;

const systemSections = [
  { id: "backups", label: "Sauvegardes" },
  { id: "accessibility", label: "Affichage & raccourcis" },
  { id: "maintenance", label: "Maintenance" },
] as const;

type SettingsView =
  | "profiles"
  | "models"
  | "budgets"
  | "capacity"
  | "security"
  | "system"
  | "display"
  | (typeof securitySections)[number]["id"]
  | (typeof systemSections)[number]["id"];

type ResolvedSettingsState = {
  category: "models" | "security" | "capacity" | "system";
  security?: (typeof securitySections)[number]["id"];
  system?: (typeof systemSections)[number]["id"];
};

function resolveSettingsView(view: SettingsView): ResolvedSettingsState {
  if (view === "security") return { category: "security", security: "guard_isolation" };
  if (view === "system") return { category: "system", system: "backups" };
  if (view === "display") return { category: "system", system: "accessibility" };
  if (view === "capacity" || view === "budgets") return { category: "capacity" };
  if (view === "models" || view === "profiles") return { category: "models" };
  const securityMatch = securitySections.find(({ id }) => id === view);
  if (securityMatch) return { category: "security", security: securityMatch.id };
  const systemMatch = systemSections.find(({ id }) => id === view);
  if (systemMatch) return { category: "system", system: systemMatch.id };
  return { category: "models" };
}

function resolveSettingsFromUrlSubView(subView: string | null): ResolvedSettingsState | null {
  if (!subView) return null;
  switch (subView) {
    case "models":
      return { category: "models" };
    case "capacity":
      return { category: "capacity" };
    case "security":
    case "security/guard":
      return { category: "security", security: "guard_isolation" };
    case "security/secrets":
      return { category: "security", security: "secrets" };
    case "security/connectors":
      return { category: "security", security: "connectors" };
    case "system":
    case "system/backups":
      return { category: "system", system: "backups" };
    case "system/display":
      return { category: "system", system: "accessibility" };
    case "system/maintenance":
      return { category: "system", system: "maintenance" };
    default:
      return null;
  }
}

export function SettingsSpace({
  transport,
  activeProject = null,
  initialSubView,
  subViewRequest,
  providerWizardRequest,
  onSubViewChange,
  onMutation,
}: {
  transport: TransportAdapter;
  activeProject?: string | null;
  initialSubView?: SettingsView;
  subViewRequest?: number;
  providerWizardRequest?: number;
  onSubViewChange?: (subView: string) => void;
  onMutation?: () => void;
}) {
  const runtime = useRuntimeContext();
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const titleId = useId();
  const target = useContext(NavigationTargetContext);
  const initialResolved = ((): ResolvedSettingsState => {
    if (initialSubView !== undefined) {
      return resolveSettingsView(initialSubView);
    }
    if (typeof window !== "undefined") {
      const parsed = parseUnleashRoute();
      if (parsed.destination === "settings") {
        const fromUrl = resolveSettingsFromUrlSubView(parsed.subView);
        if (fromUrl) return fromUrl;
      }
    }
    return { category: "models" };
  })();
  const [security, setSecurity] = useState<(typeof securitySections)[number]["id"]>(
    initialResolved.security ?? "guard_isolation",
  );
  const [system, setSystem] = useState<(typeof systemSections)[number]["id"]>(
    initialResolved.system ?? (isEnterpriseMode ? "accessibility" : "backups"),
  );
  const [category, setCategory] = useState<{ id: string; nonce: number | null }>({
    id: initialResolved.category,
    nonce: null,
  });
  const targetNonceRef = useRef(target?.nonce ?? null);
  targetNonceRef.current = target?.nonce ?? null;
  const lastSyncedRef = useRef<{
    initialSubView: SettingsView | undefined;
    subViewRequest: number | undefined;
  }>({ initialSubView, subViewRequest });

  const syncSettingsRoute = useCallback(
    (subView: string) => {
      if (typeof window !== "undefined") {
        pushUnleashRoute({ destination: "settings", subView });
      }
      onSubViewChange?.(subView);
    },
    [onSubViewChange],
  );

  useEffect(() => {
    if (
      lastSyncedRef.current.initialSubView === initialSubView &&
      lastSyncedRef.current.subViewRequest === subViewRequest
    ) {
      return;
    }
    lastSyncedRef.current = { initialSubView, subViewRequest };
    if (initialSubView === undefined) return;
    const resolved = resolveSettingsView(initialSubView);
    if (resolved.security) setSecurity(resolved.security);
    if (resolved.system) setSystem(resolved.system);
    setCategory({ id: resolved.category, nonce: targetNonceRef.current });
  }, [initialSubView, subViewRequest]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination !== "settings") return;
      const fromUrl = resolveSettingsFromUrlSubView(parsed.subView) ?? { category: "models" };
      if (fromUrl.security) setSecurity(fromUrl.security);
      if (fromUrl.system) setSystem(fromUrl.system);
      setCategory({ id: fromUrl.category, nonce: targetNonceRef.current });
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  const rawSelectedCategory =
    target?.kind === "model" && target.nonce !== category.nonce ? "models" : category.id;
  const selectedCategory =
    isEnterpriseMode && rawSelectedCategory === "capacity" ? "models" : rawSelectedCategory;
  const visibleCategories = isEnterpriseMode ? enterpriseCategories : categories;

  return (
    <section
      className="settings-space"
      aria-labelledby={titleId}
      data-enterprise-mode={isEnterpriseMode ? "true" : undefined}
    >
      <h2 className="local-page-heading" id={titleId}>
        Paramètres
      </h2>

      <Tabs
        selectedKey={selectedCategory}
        onSelectionChange={(key) => {
          if (typeof key === "string") {
            setCategory({ id: key, nonce: target?.nonce ?? null });
            if (key === "security") {
              syncSettingsRoute(
                isEnterpriseMode || security === "guard_isolation"
                  ? "security"
                  : `security/${security}`,
              );
            } else if (key === "system") {
              syncSettingsRoute(
                isEnterpriseMode || system === "backups" ? "system" : `system/${system}`,
              );
            } else {
              syncSettingsRoute(key);
            }
          }
        }}
        className="settings-tabs"
      >
        <TabList aria-label="Paramètres" className="settings-tablist">
          {visibleCategories.map(({ id, label }) => (
            <Tab key={id} id={id} className="settings-tab">
              {label}
            </Tab>
          ))}
        </TabList>

        <TabPanel id="models" className="settings-tabpanel">
          <ProviderProfilesPanel
            transport={transport}
            {...(providerWizardRequest !== undefined
              ? { openWizardRequest: providerWizardRequest }
              : {})}
          />
        </TabPanel>

        <TabPanel id="security" className="settings-tabpanel">
          {isEnterpriseMode ? (
            <GuardSettings transport={transport} />
          ) : (
            <>
              <SpaceSubNav
                label="Réglages de sécurité"
                items={securitySections}
                activeId={security}
                onChange={(id) => {
                  const section = securitySections.find((item) => item.id === id);
                  if (section) {
                    setSecurity(section.id);
                    syncSettingsRoute(
                      section.id === "guard_isolation"
                        ? "security/guard"
                        : `security/${section.id}`,
                    );
                  }
                }}
              />
              {security === "guard_isolation" ? <GuardSettings transport={transport} /> : null}
              {security === "secrets" ? <NativeSecretsSettings transport={transport} /> : null}
              {security === "connectors" ? (
                <SpaceErrorBoundary
                  spaceLabel="les connecteurs"
                  resetKey={`${selectedCategory}/${security}`}
                >
                  <Suspense
                    fallback={<Skeleton variant="space" label="Chargement des connecteurs…" />}
                  >
                    <ConnectorsSpace transport={transport} />
                  </Suspense>
                </SpaceErrorBoundary>
              ) : null}
            </>
          )}
        </TabPanel>

        {!isEnterpriseMode ? (
          <TabPanel id="capacity" className="settings-tabpanel">
            <BudgetSettings transport={transport} projectId={activeProject} />
          </TabPanel>
        ) : null}

        <TabPanel id="system" className="settings-tabpanel space-stack">
          {isEnterpriseMode ? (
            <DisplaySettings />
          ) : (
            <>
              <RemoteAccessWizard />
              <SpaceSubNav
                label="Réglages du système"
                items={systemSections}
                activeId={system}
                onChange={(id) => {
                  const section = systemSections.find((item) => item.id === id);
                  if (section) {
                    setSystem(section.id);
                    syncSettingsRoute(
                      section.id === "accessibility" ? "system/display" : `system/${section.id}`,
                    );
                  }
                }}
              />
              {system === "backups" ? (
                <BackupsPanel transport={transport} onMutation={onMutation} />
              ) : null}
              {system === "accessibility" ? <DisplaySettings /> : null}
              {system === "maintenance" ? (
                <MaintenanceSettings
                  transport={transport}
                  projectId={activeProject}
                  onMutation={onMutation}
                />
              ) : null}
            </>
          )}
        </TabPanel>
      </Tabs>
    </section>
  );
}
