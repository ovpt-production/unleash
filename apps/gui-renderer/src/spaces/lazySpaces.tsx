// SPDX-License-Identifier: Apache-2.0

import { lazy, type ComponentProps, type ComponentType, type LazyExoticComponent } from "react";
import type { AgentsSpace as AgentsSpaceComponent } from "./AgentsSpace";
import type { AutomationsSpace as AutomationsSpaceComponent } from "./AutomationsSpace";
import type { ConnectorsSpace as ConnectorsSpaceComponent } from "./ConnectorsSpace";
import type { KnowledgeSpace as KnowledgeSpaceComponent } from "./KnowledgeSpace";
import type { MissionsSpace as MissionsSpaceComponent } from "./MissionsSpace";
import type { ReportsSpace as ReportsSpaceComponent } from "./ReportsSpace";
import type { SettingsSpace as SettingsSpaceComponent } from "./SettingsSpace";
import type { StudioSpace as StudioSpaceComponent } from "./StudioSpace";
import type { TerminalsSpace as TerminalsSpaceComponent } from "./TerminalsSpace";
import type { WorkflowsSpace as WorkflowsSpaceComponent } from "./WorkflowsSpace";
import type { WorkspacesSpace as WorkspacesSpaceComponent } from "./WorkspacesSpace";

const retryableLazyResets = new Set<() => void>();

/**
 * Réinitialise uniquement les imports différés en échec lors d’un clic explicite
 * sur « Réessayer » dans `SpaceErrorBoundary`, évitant qu’un second passage
 * synchrone de React ne relance le loader avant l’affichage du repli d’erreur.
 */
export function resetFailedLazySpaces(): void {
  for (const reset of retryableLazyResets) {
    reset();
  }
}

/**
 * AUI-4247 : enveloppe `React.lazy` afin qu’un rejet d’import différé invalide
 * l’instance mise en cache ; le bouton « Réessayer » de `SpaceErrorBoundary`
 * crée alors une nouvelle tentative réelle de chargement du module.
 */
export function createRetryableLazy<P extends object>(
  loader: () => Promise<{ readonly default: ComponentType<P> }>,
): ComponentType<P> {
  let failed = false;
  const instantiate = (): LazyExoticComponent<ComponentType<P>> =>
    lazy(() =>
      loader().catch((error: unknown) => {
        failed = true;
        throw error;
      }),
    );
  let CurrentLazy: LazyExoticComponent<ComponentType<P>> = instantiate();

  retryableLazyResets.add(() => {
    if (failed) {
      failed = false;
      CurrentLazy = instantiate();
    }
  });

  return function RetryableLazySpace(props: P) {
    return <CurrentLazy {...props} />;
  };
}

// Keep the conversational entry point in the shell. Secondary workspaces load
// on first use and retain React's module cache across navigation and reconnects,
// while recreating the lazy import cleanly after a transient load failure.
export const AutomationsSpace = createRetryableLazy<
  ComponentProps<typeof AutomationsSpaceComponent>
>(() => import("./AutomationsSpace").then((module) => ({ default: module.AutomationsSpace })));
export const ConnectorsSpace = createRetryableLazy<ComponentProps<typeof ConnectorsSpaceComponent>>(
  () => import("./ConnectorsSpace").then((module) => ({ default: module.ConnectorsSpace })),
);
export const AgentsSpace = createRetryableLazy<ComponentProps<typeof AgentsSpaceComponent>>(() =>
  import("./AgentsSpace").then((module) => ({ default: module.AgentsSpace })),
);
export const KnowledgeSpace = createRetryableLazy<ComponentProps<typeof KnowledgeSpaceComponent>>(
  () => import("./KnowledgeSpace").then((module) => ({ default: module.KnowledgeSpace })),
);
export const MissionsSpace = createRetryableLazy<ComponentProps<typeof MissionsSpaceComponent>>(
  () => import("./MissionsSpace").then((module) => ({ default: module.MissionsSpace })),
);
export const ReportsSpace = createRetryableLazy<ComponentProps<typeof ReportsSpaceComponent>>(() =>
  import("./ReportsSpace").then((module) => ({ default: module.ReportsSpace })),
);
export const SettingsSpace = createRetryableLazy<ComponentProps<typeof SettingsSpaceComponent>>(
  () => import("./SettingsSpace").then((module) => ({ default: module.SettingsSpace })),
);
export const StudioSpace = createRetryableLazy<ComponentProps<typeof StudioSpaceComponent>>(() =>
  import("./StudioSpace").then((module) => ({ default: module.StudioSpace })),
);
export const TerminalsSpace = createRetryableLazy<ComponentProps<typeof TerminalsSpaceComponent>>(
  () => import("./TerminalsSpace").then((module) => ({ default: module.TerminalsSpace })),
);
export const WorkflowsSpace = createRetryableLazy<ComponentProps<typeof WorkflowsSpaceComponent>>(
  () => import("./WorkflowsSpace").then((module) => ({ default: module.WorkflowsSpace })),
);
export const WorkspacesSpace = createRetryableLazy<ComponentProps<typeof WorkspacesSpaceComponent>>(
  () => import("./WorkspacesSpace").then((module) => ({ default: module.WorkspacesSpace })),
);
