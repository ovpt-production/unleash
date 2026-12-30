// SPDX-License-Identifier: Apache-2.0

import { Suspense, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { Button, Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { Skeleton } from "../components/Skeleton";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute, replaceUnleashRoute } from "../ipc/router";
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
import { t, useI18n } from "../i18n";

const categories = [
  {
    id: "models",
    get label() {
      return t("ui.components.ui.GlobalHealthPill.modeles_ia_efc4e1");
    },
  },
  {
    id: "security",
    get label() {
      return t("ui.spaces.SettingsSpace.securite_garde_a244f3");
    },
  },
  {
    id: "capacity",
    get label() {
      return t("ui.spaces.SettingsSpace.budgets_capacite_86c337");
    },
  },
  {
    id: "system",
    get label() {
      return t("ui.spaces.SettingsSpace.systeme_sauvegardes_80b24b");
    },
  },
] as const;

const enterpriseCategories = [
  {
    id: "models",
    get label() {
      return t("ui.components.charts.ModelCostComparisonChart.modeles_entreprise_a26d8e");
    },
  },
  {
    id: "security",
    get label() {
      return t("ui.spaces.SettingsSpace.gouvernance_ai_guard_4b5804");
    },
  },
  { id: "system", label: "Affichage" },
] as const;

const securitySections = [
  {
    id: "guard_isolation",
    get label() {
      return t("ui.spaces.SettingsSpace.protection_et_approbations_f53b4c");
    },
  },
  { id: "secrets", label: "Coffre de secrets" },
  {
    id: "connectors",
    get label() {
      return t("nav.dest.connectors");
    },
  },
] as const;

const systemSections = [
  {
    id: "backups",
    get label() {
      return t("ui.spaces.SettingsSpace.sauvegardes_64fb00");
    },
  },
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
    case "system/accessibility":
      return { category: "system", system: "accessibility" };
    case "system/maintenance":
      return { category: "system", system: "maintenance" };
    default:
      return null;
  }
}

const CONNECTORS_DRAFT_STORAGE_KEY = "unleash.settings.connectors.draft.v1";

function readPreservedSettingsQuery(): Record<string, string> | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  const demo = params.get("demo");
  return demo !== null ? { demo } : undefined;
}

function canonicalSettingsSubView(
  category: string,
  security: (typeof securitySections)[number]["id"],
  system: (typeof systemSections)[number]["id"],
  isEnterpriseMode: boolean,
): string {
  if (category === "security") {
    if (isEnterpriseMode || security === "guard_isolation") {
      return "security";
    }
    return `security/${security}`;
  }
  if (category === "system") {
    if (isEnterpriseMode || system === "backups") {
      return "system";
    }
    if (system === "accessibility") {
      return "system/display";
    }
    return `system/${system}`;
  }
  return category;
}

function readConnectorsDraft(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.sessionStorage.getItem(CONNECTORS_DRAFT_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeConnectorsDraft(value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value.trim().length > 0) {
      window.sessionStorage.setItem(CONNECTORS_DRAFT_STORAGE_KEY, value);
    } else {
      window.sessionStorage.removeItem(CONNECTORS_DRAFT_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}

export function SettingsSpace({
  transport,
  activeProject = null,
  daemonReady,
  initialSubView,
  subViewRequest,
  providerWizardRequest,
  onSubViewChange,
  onMutation,
}: {
  transport: TransportAdapter;
  activeProject?: string | null;
  daemonReady?: boolean;
  initialSubView?: SettingsView;
  subViewRequest?: number;
  providerWizardRequest?: number;
  onSubViewChange?: (subView: string) => void;
  onMutation?: () => void;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const isDemoMode =
    runtime.runtimeMode === "demo" ||
    (typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("demo") === "1");
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const effectiveDaemonReady = daemonReady ?? (!isDemoMode && runtime.sseConnected);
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
  const [connectorsMounted, setConnectorsMounted] = useState(
    () => initialResolved.category === "security" && initialResolved.security === "connectors",
  );
  const [connectorsDraft, setConnectorsDraft] = useState<string>(() => readConnectorsDraft());
  const targetNonceRef = useRef(target?.nonce ?? null);
  targetNonceRef.current = target?.nonce ?? null;
  const lastSyncedRef = useRef<{
    initialSubView: SettingsView | undefined;
    subViewRequest: number | undefined;
  }>({ initialSubView, subViewRequest });

  const syncSettingsRoute = useCallback(
    (subView: string) => {
      if (typeof window !== "undefined") {
        const query = readPreservedSettingsQuery();
        pushUnleashRoute(
          query
            ? { destination: "settings", subView, query }
            : { destination: "settings", subView },
        );
      }
      onSubViewChange?.(subView);
    },
    [onSubViewChange],
  );

  // Normaliser en mode entreprise les anciennes sous-routes locales indisponibles sans masquer /settings/capacity.
  useEffect(() => {
    if (!isEnterpriseMode || typeof window === "undefined") return;
    const parsed = parseUnleashRoute();
    if (parsed.destination !== "settings" || !parsed.subView) return;
    const unavailableLocalSubViews = new Set([
      "security/secrets",
      "security/connectors",
      "system/backups",
      "system/maintenance",
    ]);
    if (unavailableLocalSubViews.has(parsed.subView)) {
      const normalized = parsed.subView.startsWith("security/") ? "security" : "system";
      const query = readPreservedSettingsQuery();
      replaceUnleashRoute(
        query
          ? { destination: "settings", subView: normalized, query }
          : { destination: "settings", subView: normalized },
      );
    }
  }, [isEnterpriseMode]);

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
    if (resolved.security) {
      setSecurity(resolved.security);
      if (resolved.security === "connectors") setConnectorsMounted(true);
    }
    if (resolved.system) setSystem(resolved.system);
    setCategory({ id: resolved.category, nonce: targetNonceRef.current });
  }, [initialSubView, subViewRequest]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination !== "settings") return;
      const fromUrl = resolveSettingsFromUrlSubView(parsed.subView) ?? { category: "models" };
      if (fromUrl.security) {
        setSecurity(fromUrl.security);
        if (fromUrl.security === "connectors") setConnectorsMounted(true);
      }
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
  const enterpriseCapacityRoute = isEnterpriseMode && rawSelectedCategory === "capacity";
  const selectedCategory = enterpriseCapacityRoute ? "models" : rawSelectedCategory;
  const visibleCategories = isEnterpriseMode ? enterpriseCategories : categories;

  return (
    <section
      className="settings-space"
      aria-labelledby={titleId}
      data-enterprise-mode={isEnterpriseMode ? "true" : undefined}
    >
      <h1 className="local-page-heading" id={titleId}>
        {t("ui.ipc.router.parametres_ef8f01")}{" "}
      </h1>

      <Tabs
        selectedKey={selectedCategory}
        onSelectionChange={(key) => {
          if (typeof key === "string") {
            setCategory({ id: key, nonce: target?.nonce ?? null });
            if (key === "security" && security === "connectors") {
              setConnectorsMounted(true);
            }
            syncSettingsRoute(canonicalSettingsSubView(key, security, system, isEnterpriseMode));
          }
        }}
        className="settings-tabs"
      >
        <TabList aria-label={t("ui.ipc.router.parametres_ef8f01")} className="settings-tablist">
          {visibleCategories.map(({ id, label }) => (
            <Tab key={id} id={id} className="settings-tab">
              {label}
            </Tab>
          ))}
        </TabList>

        <TabPanel id="models" className="settings-tabpanel">
          {enterpriseCapacityRoute ? (
            <div className="space-stack" data-testid="enterprise-capacity-route-view">
              <div className="space-actions">
                <Button
                  className="control-button"
                  data-testid="enterprise-capacity-back-models"
                  onPress={() => {
                    setCategory({ id: "models", nonce: target?.nonce ?? null });
                    syncSettingsRoute("models");
                  }}
                >
                  {t("ui.spaces.SettingsSpace.revenir_aux_modeles_entrepri_03aebc")}{" "}
                </Button>
              </div>
              <BudgetSettings transport={transport} projectId={activeProject} />
            </div>
          ) : (
            <ProviderProfilesPanel
              transport={transport}
              {...(providerWizardRequest !== undefined
                ? { openWizardRequest: providerWizardRequest }
                : {})}
            />
          )}
        </TabPanel>

        <TabPanel id="security" className="settings-tabpanel">
          {isEnterpriseMode ? (
            <GuardSettings transport={transport} />
          ) : (
            <>
              <SpaceSubNav
                label={t("ui.spaces.SettingsSpace.reglages_de_securite_f8d4f4")}
                items={securitySections}
                activeId={security}
                onChange={(id) => {
                  const section = securitySections.find((item) => item.id === id);
                  if (section) {
                    setSecurity(section.id);
                    if (section.id === "connectors") {
                      setConnectorsMounted(true);
                    }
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
              {connectorsMounted || security === "connectors" ? (
                <div
                  hidden={security !== "connectors"}
                  data-testid="settings-connectors-host"
                  onInput={(event) => {
                    const targetEl = event.target;
                    if (
                      targetEl instanceof HTMLInputElement &&
                      targetEl.type !== "checkbox" &&
                      targetEl.type !== "radio"
                    ) {
                      const nextValue = targetEl.value;
                      setConnectorsDraft(nextValue);
                      writeConnectorsDraft(nextValue);
                    }
                  }}
                >
                  {connectorsDraft.trim().length > 0 ? (
                    <div
                      className="space-receipt-card space-mb-2"
                      role="status"
                      data-testid="settings-connectors-draft-banner"
                    >
                      <span>
                        {t("ui.spaces.SettingsSpace.brouillon_conserve_pour_la_s_b006da")}{" "}
                        <strong className="mono">{connectorsDraft}</strong>
                      </span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setConnectorsDraft("");
                          writeConnectorsDraft("");
                        }}
                      >
                        {t("ui.spaces.SettingsSpace.effacer_le_brouillon_f1f861")}{" "}
                      </Button>
                    </div>
                  ) : null}
                  <SpaceErrorBoundary
                    spaceLabel={t("ui.spaces.SettingsSpace.les_connecteurs_8559a3")}
                    resetKey="settings/connectors"
                  >
                    <Suspense
                      fallback={
                        <Skeleton
                          variant="space"
                          label={t("ui.spaces.SettingsSpace.chargement_des_connecteurs_496c1c")}
                        />
                      }
                    >
                      <ConnectorsSpace transport={transport} />
                    </Suspense>
                  </SpaceErrorBoundary>
                </div>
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
              <SpaceSubNav
                label={t("ui.spaces.SettingsSpace.reglages_du_systeme_389d58")}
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
                <BackupsPanel
                  transport={transport}
                  daemonReady={effectiveDaemonReady}
                  onMutation={onMutation}
                />
              ) : null}
              {system === "accessibility" ? <DisplaySettings /> : null}
              {system === "maintenance" ? (
                <MaintenanceSettings
                  transport={transport}
                  projectId={activeProject}
                  onMutation={onMutation}
                />
              ) : null}
              <details
                className="ovpt-disclosure local-disclosure space-mt-3"
                data-testid="remote-access-disclosure"
              >
                <summary>
                  {isDemoMode
                    ? t("ui.spaces.SettingsSpace.mode_demonstration_donnees_s_637220")
                    : t("ui.spaces.SettingsSpace.acces_distant_et_appairage_35fe9a")}
                </summary>
                {isDemoMode ? (
                  <section
                    className="panel-card space-panel space-mt-2"
                    aria-label={t("ui.spaces.SettingsSpace.mode_demonstration_a6d1ba")}
                    data-testid="demo-runtime-mode-card"
                  >
                    <div className="panel-header">
                      <div>
                        <h3 className="panel-title">
                          {t("ui.spaces.SettingsSpace.demonstration_avec_donnees_s_6ca184")}
                        </h3>
                        <p className="space-subtitle">
                          {t("ui.spaces.SettingsSpace.apercu_local_simule_sans_con_5b1d22")}{" "}
                        </p>
                      </div>
                      <span className="badge badge-attention">
                        {t("ui.spaces.SettingsSpace.mode_simule_7b6a78")}
                      </span>
                    </div>
                    <dl className="space-kv-list">
                      <div>
                        <dt>Environnement</dt>
                        <dd>{t("ui.spaces.SettingsSpace.demonstration_avec_donnees_s_f62ed9")}</dd>
                      </div>
                      <div>
                        <dt>{t("ui.spaces.SettingsSpace.session_f7f199")}</dt>
                        <dd>{t("ui.spaces.SettingsSpace.session_de_demonstration_sim_2aa366")}</dd>
                      </div>
                      <div>
                        <dt>
                          {t("ui.components.wizards.RemoteAccessWizard.flux_temps_reel_5e20cb")}
                        </dt>
                        <dd>{t("ui.spaces.SettingsSpace.simule_non_connecte_au_servi_4687d3")}</dd>
                      </div>
                    </dl>
                  </section>
                ) : (
                  <div className="space-mt-2">
                    <RemoteAccessWizard />
                  </div>
                )}
              </details>
            </>
          )}
        </TabPanel>
      </Tabs>
    </section>
  );
}
