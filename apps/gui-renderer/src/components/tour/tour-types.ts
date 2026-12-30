// SPDX-License-Identifier: Apache-2.0
/**
 * OVPT Guided Tour Types & Persistence (M318 Phase 2)
 * - Zero external dependencies (React + TypeScript + Web APIs)
 * - Memory fallback when localStorage is unavailable (Tauri WebView / private mode)
 * - E2E safe (?tour=off, navigator.webdriver === true unless ?tour=on)
 */

import type { TranslationParams } from "../../i18n";

export type TourPlacement = "top" | "bottom" | "left" | "right" | "center";

export type TourReactiveTrigger =
  | { readonly type: "manual" }
  | { readonly type: "click"; readonly selector?: string }
  | { readonly type: "input"; readonly selector?: string }
  | { readonly type: "route"; readonly match: string | RegExp }
  | { readonly type: "selector"; readonly selector: string };

export interface OvptTourStep {
  readonly id: string;
  /** CSS selector targeting the highlighted UI element (e.g. '[data-tour="unleash-nav-skills"]') */
  readonly target?: string;
  /** Optional fallback selector used when primary target is absent or hidden */
  readonly fallbackTarget?: string;
  /** i18n key for step title */
  readonly titleKey: string;
  /** i18n key for step description */
  readonly bodyKey: string;
  /** Optional i18n key for reactive action hint */
  readonly hintKey?: string;
  /** Optional secondary badge/callout i18n key (e.g. "Confined by AI-Guard") */
  readonly calloutKey?: string;
  /** Optional preferred popover placement */
  readonly placement?: TourPlacement;
  /** Reactive trigger that auto-advances when the user performs the real UI action */
  readonly reactiveTrigger?: TourReactiveTrigger;
  /** Optional role filter (omit or include 'all' for every user) */
  readonly roles?: readonly string[];
  /** Optional callback invoked when entering this step */
  readonly onEnter?: () => void;
}

export interface OvptGuidedTourProps {
  readonly productKey: string;
  readonly steps: readonly OvptTourStep[];
  readonly activeRole?: string;
  /** Controlled open state (allows header button trigger + external control) */
  readonly isOpen: boolean;
  /** Temporarily hide tour overlay without losing step progress (e.g. while modal/palette is open) */
  readonly paused?: boolean;
  readonly onClose: () => void;
  readonly onComplete?: () => void;
  /** Translation function from product I18nProvider */
  readonly t: (key: string, params?: TranslationParams) => string;
  /** Current pathname/view string to drive route reactive triggers */
  readonly currentRoute?: string;
}

export const TOUR_STORAGE_PREFIX = "ovpt.tour.";
export const TOUR_STORAGE_SUFFIX = ".v1.completed";

const memoryCompletedProducts = new Set<string>();

export function getTourStorageKey(productKey: string): string {
  return `${TOUR_STORAGE_PREFIX}${productKey}${TOUR_STORAGE_SUFFIX}`;
}

export function isTourCompleted(productKey: string): boolean {
  if (memoryCompletedProducts.has(productKey)) {
    return true;
  }
  try {
    const val = window.localStorage.getItem(getTourStorageKey(productKey));
    return val === "1" || val === "true";
  } catch {
    return memoryCompletedProducts.has(productKey);
  }
}

export function setTourCompleted(productKey: string, completed = true): void {
  if (completed) {
    memoryCompletedProducts.add(productKey);
  } else {
    memoryCompletedProducts.delete(productKey);
  }
  try {
    if (completed) {
      window.localStorage.setItem(getTourStorageKey(productKey), "1");
    } else {
      window.localStorage.removeItem(getTourStorageKey(productKey));
    }
  } catch {
    // Ignore storage errors (private mode / restricted Tauri WebView)
  }
}

export function resetTourMemoryForTests(): void {
  memoryCompletedProducts.clear();
}

/**
 * Determines whether the guided tour should auto-open on first visit.
 * - Never auto-opens when ?tour=off is set
 * - Never auto-opens under Playwright/WebDriver (navigator.webdriver === true) UNLESS ?tour=on is explicitly set
 * - Always opens when ?tour=on is explicitly passed (useful for E2E & QA verification)
 */
export function shouldAutoStartTour(productKey: string, hasConflictingModal = false): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const hashQuery = window.location.hash.includes("?")
    ? new URLSearchParams(window.location.hash.split("?")[1] ?? "")
    : null;
  const tourParam = params.get("tour") ?? hashQuery?.get("tour");

  if (tourParam === "off") return false;
  if (tourParam === "on") return true;

  if (hasConflictingModal) return false;
  if (typeof navigator !== "undefined" && navigator.webdriver) return false;

  return !isTourCompleted(productKey);
}
