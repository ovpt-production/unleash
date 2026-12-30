// SPDX-License-Identifier: Apache-2.0
/**
 * OVPT · Unleash — 7 Reactive Guided Tour Steps (M318 Phase 2)
 * Role variants:
 * - standard: full 7-step tour (local/cloud Web or Tauri Desktop)
 * - enterprise_k8s: step 2 targets PersistentWorkspaceBanner when <= 1 project is mounted + highlights AI-Guard confinement
 * - readonly: 5-step exploration tour (skips write/creation steps: chat-composer & workflows-automation)
 */

import type { OvptTourStep } from "./tour-types";

export type UnleashTourRole = "standard" | "enterprise_k8s" | "readonly";

export function resolveUnleashTourRole(options: {
  readonly readOnly: boolean;
  readonly isK8sManaged: boolean;
}): UnleashTourRole {
  if (options.readOnly) return "readonly";
  if (options.isK8sManaged) return "enterprise_k8s";
  return "standard";
}

export function buildUnleashTourSteps(options?: {
  readonly isK8sManaged?: boolean;
  readonly projectCount?: number;
}): readonly OvptTourStep[] {
  const isK8s = options?.isK8sManaged === true;
  const singleProjectK8s = isK8s && (options.projectCount ?? 0) <= 1;

  return [
    {
      id: "welcome",
      target: '[data-tour="unleash-welcome-chat"]',
      fallbackTarget: "#main-content",
      titleKey: "tour.unleash.welcome.title",
      bodyKey: isK8s ? "tour.unleash.welcome.bodyK8s" : "tour.unleash.welcome.body",
      ...(isK8s ? { calloutKey: "tour.unleash.confinedBadge" } : {}),
      placement: "bottom",
      reactiveTrigger: { type: "manual" },
      roles: ["all"],
    },
    {
      id: "context-selector",
      target: singleProjectK8s
        ? '[data-testid="persistent-workspace-banner"]'
        : '[data-tour="unleash-context-bar"]',
      fallbackTarget: '[data-testid="persistent-workspace-banner"]',
      titleKey: "tour.unleash.contextSelector.title",
      bodyKey: isK8s ? "tour.unleash.contextSelector.bodyK8s" : "tour.unleash.contextSelector.body",
      hintKey: "tour.unleash.contextSelector.hint",
      ...(isK8s ? { calloutKey: "tour.unleash.confinedBadge" } : {}),
      placement: "bottom",
      reactiveTrigger: { type: "click" },
      roles: ["all"],
    },
    {
      id: "chat-composer",
      target: '[data-tour="unleash-chat-composer"]',
      fallbackTarget: '[data-testid="chat-composer-input"]',
      titleKey: "tour.unleash.chatComposer.title",
      bodyKey: "tour.unleash.chatComposer.body",
      hintKey: "tour.unleash.chatComposer.hint",
      placement: "top",
      reactiveTrigger: { type: "input" },
      roles: ["standard", "enterprise_k8s"],
    },
    {
      id: "skills-studio",
      target: '[data-tour="unleash-nav-skills"]',
      titleKey: "tour.unleash.skillsStudio.title",
      bodyKey: "tour.unleash.skillsStudio.body",
      hintKey: "tour.unleash.skillsStudio.hint",
      placement: "right",
      reactiveTrigger: { type: "route", match: "/skills" },
      roles: ["all"],
    },
    {
      id: "workspaces-git",
      target: '[data-tour="unleash-nav-workspaces"]',
      titleKey: "tour.unleash.workspacesGit.title",
      bodyKey: "tour.unleash.workspacesGit.body",
      hintKey: "tour.unleash.workspacesGit.hint",
      placement: "right",
      reactiveTrigger: { type: "route", match: "/workspaces" },
      roles: ["all"],
    },
    {
      id: "workflows-automation",
      target: '[data-tour="unleash-nav-workflows"]',
      titleKey: "tour.unleash.workflowsAutomation.title",
      bodyKey: "tour.unleash.workflowsAutomation.body",
      hintKey: "tour.unleash.workflowsAutomation.hint",
      placement: "right",
      reactiveTrigger: { type: "route", match: "/workflows" },
      roles: ["standard", "enterprise_k8s"],
    },
    {
      id: "activity-and-health",
      target: '[data-tour="unleash-nav-activity"]',
      titleKey: "tour.unleash.activityAndSuite.title",
      bodyKey: isK8s
        ? "tour.unleash.activityAndSuite.bodyK8s"
        : "tour.unleash.activityAndSuite.body",
      calloutKey: "tour.unleash.suiteCallout",
      hintKey: "tour.unleash.activityAndSuite.hint",
      placement: "right",
      reactiveTrigger: { type: "route", match: "/activity" },
      roles: ["all"],
    },
  ];
}
