// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { setTourCompleted, type OvptGuidedTourProps, type OvptTourStep } from "./tour-types";
import "./OvptGuidedTour.css";

type ResolvedPlacement = "top" | "bottom" | "left" | "right" | "center";

const CONFLICTING_MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-testid="ovpt-tour-popover"]), .ui-modal-backdrop, .chat-overlay, .navigation-backdrop';

function matchesStepRole(step: OvptTourStep, activeRole?: string): boolean {
  if (!step.roles || step.roles.length === 0 || step.roles.includes("all")) {
    return true;
  }
  if (!activeRole) return true;
  return step.roles.includes(activeRole);
}

function queryVisibleElement(selector?: string): HTMLElement | null {
  if (!selector || typeof document === "undefined") return null;
  try {
    const candidates = document.querySelectorAll<HTMLElement>(selector);
    for (const el of candidates) {
      if (el.hidden || el.closest("[hidden]")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      return el;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveStepTarget(step: OvptTourStep): HTMLElement | null {
  return queryVisibleElement(step.target) ?? queryVisibleElement(step.fallbackTarget);
}

function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) {
    return !el.closest("[hidden]") && !el.closest('[aria-hidden="true"]');
  }
  if (el.hidden || el.closest("[hidden]")) return false;
  if (el.getAttribute("aria-hidden") === "true" || el.closest('[aria-hidden="true"]')) {
    return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
  }
  return true;
}

function canReceiveFocus(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.hasAttribute("disabled")) return false;
  if (!isElementVisible(el)) return false;
  return true;
}

function matchesRoutePattern(currentRoute: string, match: string | RegExp): boolean {
  if (match instanceof RegExp) {
    return match.test(currentRoute);
  }
  const normalizedPattern = match.trim();
  if (!normalizedPattern) return false;
  const [routePathRaw = ""] = currentRoute.split(/[?#]/, 1);
  const [patternPathRaw = ""] = normalizedPattern.split(/[?#]/, 1);
  const cleanRoute = routePathRaw.replace(/\/+$/, "") || "/";
  const cleanPattern = patternPathRaw.replace(/\/+$/, "") || "/";
  if (cleanPattern === "/") {
    return cleanRoute === "/";
  }
  const routeSegments = cleanRoute.split("/").filter(Boolean);
  const patternSegments = cleanPattern.split("/").filter(Boolean);
  if (patternSegments.length === 0 || patternSegments.length > routeSegments.length) {
    return false;
  }
  for (let start = 0; start <= routeSegments.length - patternSegments.length; start += 1) {
    let allMatch = true;
    for (let offset = 0; offset < patternSegments.length; offset += 1) {
      if (routeSegments[start + offset] !== patternSegments[offset]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return true;
    }
  }
  return false;
}

function hasOpenConflictingModal(): boolean {
  if (typeof document === "undefined") return false;
  const matches = document.querySelectorAll(CONFLICTING_MODAL_SELECTOR);
  for (const el of matches) {
    if (isElementVisible(el)) {
      return true;
    }
  }
  return false;
}

export function OvptGuidedTour({
  productKey,
  steps,
  activeRole,
  isOpen,
  paused = false,
  onClose,
  onComplete,
  t,
  currentRoute,
}: OvptGuidedTourProps) {
  const activeSteps = useMemo(
    () => steps.filter((step) => matchesStepRole(step, activeRole)),
    [steps, activeRole],
  );

  const [stepIndex, setStepIndex] = useState(0);
  const [reactiveDone, setReactiveDone] = useState(false);
  const [hasTarget, setHasTarget] = useState(false);
  const [placement, setPlacement] = useState<ResolvedPlacement>("center");
  const [modalPaused, setModalPaused] = useState(false);

  const spotlightRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const titleId = useId();
  const bodyId = useId();

  const restoreFocus = useCallback(() => {
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    if (!target || !canReceiveFocus(target)) {
      return;
    }
    try {
      target.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors if element became non-focusable.
    }
  }, []);

  // Capture trigger focus on open (false -> true) and restore on close (true -> false)
  useLayoutEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        active.isConnected &&
        !popoverRef.current?.contains(active)
      ) {
        previousFocusRef.current = active;
      } else {
        previousFocusRef.current = null;
      }
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreFocus();
    }
  }, [isOpen, restoreFocus]);

  // Restore focus if the tour unmounts while open
  useLayoutEffect(
    () => () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        restoreFocus();
      }
    },
    [restoreFocus],
  );

  const effectivePaused = paused || modalPaused;
  const clampedIndex = Math.min(stepIndex, Math.max(0, activeSteps.length - 1));
  const currentStep = activeSteps[clampedIndex];
  const isFirst = clampedIndex <= 0;
  const isLast = clampedIndex >= activeSteps.length - 1;

  // Reset step index when reopened
  useEffect(() => {
    if (isOpen) {
      setStepIndex(0);
      setReactiveDone(false);
    }
  }, [isOpen]);

  // Auto-pause whenever a modal dialog, command palette, wizard, or mobile drawer is open
  useEffect(() => {
    if (!isOpen || typeof document === "undefined") {
      setModalPaused(false);
      return undefined;
    }
    const syncModalState = () => {
      setModalPaused(hasOpenConflictingModal());
    };
    syncModalState();
    if (typeof MutationObserver === "undefined") {
      return undefined;
    }
    const observer = new MutationObserver(syncModalState);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "hidden", "open", "class"],
    });
    return () => {
      observer.disconnect();
    };
  }, [isOpen]);

  const finishTour = useCallback(() => {
    setTourCompleted(productKey, true);
    onComplete?.();
    onClose();
    restoreFocus();
  }, [productKey, onComplete, onClose, restoreFocus]);

  const skipTour = useCallback(() => {
    setTourCompleted(productKey, true);
    onClose();
    restoreFocus();
  }, [productKey, onClose, restoreFocus]);

  const goNext = useCallback(() => {
    setReactiveDone(false);
    if (clampedIndex >= activeSteps.length - 1) {
      finishTour();
    } else {
      setStepIndex((index) => Math.min(index + 1, activeSteps.length - 1));
    }
  }, [clampedIndex, activeSteps.length, finishTour]);

  const goPrev = useCallback(() => {
    setReactiveDone(false);
    setStepIndex((index) => Math.max(index - 1, 0));
  }, []);

  // Optional onEnter hook
  useEffect(() => {
    if (!isOpen || effectivePaused || !currentStep) return;
    currentStep.onEnter?.();
  }, [isOpen, effectivePaused, currentStep]);

  // Measure and position spotlight & popover using CSS custom properties (zero inline JSX styles)
  const updatePosition = useCallback(() => {
    if (!isOpen || effectivePaused || !currentStep) return;
    const targetEl = resolveStepTarget(currentStep);
    const popEl = popoverRef.current;
    const spotEl = spotlightRef.current;

    if (!targetEl) {
      setHasTarget(false);
      setPlacement("center");
      if (popEl) {
        popEl.style.removeProperty("--ovpt-tour-pop-top");
        popEl.style.removeProperty("--ovpt-tour-pop-left");
      }
      return;
    }

    setHasTarget(true);
    const rect = targetEl.getBoundingClientRect();
    const pad = 6;
    const edge = 4;
    const vw = Math.max(edge * 2, window.innerWidth);
    const vh = Math.max(edge * 2, window.innerHeight);
    const left = Math.min(Math.max(edge, rect.left - pad), vw - edge);
    const top = Math.min(Math.max(edge, rect.top - pad), vh - edge);
    const right = Math.min(vw - edge, rect.left + rect.width + pad);
    const bottom = Math.min(vh - edge, rect.top + rect.height + pad);
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);

    if (spotEl) {
      spotEl.style.setProperty("--ovpt-tour-spot-top", `${String(Math.round(top))}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-left", `${String(Math.round(left))}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-width", `${String(Math.round(width))}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-height", `${String(Math.round(height))}px`);
    }

    if (popEl) {
      const popRect = popEl.getBoundingClientRect();
      const popW = popRect.width || 350;
      const popH = popRect.height || 220;
      const gap = 14;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      const pref = currentStep.placement ?? "bottom";
      const spaceBelow = vh - (top + height);
      const spaceAbove = top;
      const spaceRight = vw - (left + width);
      const spaceLeft = left;

      let chosen: ResolvedPlacement = pref;
      if (pref === "bottom" && spaceBelow < popH + gap) {
        chosen = spaceAbove >= popH + gap ? "top" : spaceRight >= popW + gap ? "right" : "center";
      } else if (pref === "top" && spaceAbove < popH + gap) {
        chosen = spaceBelow >= popH + gap ? "bottom" : "center";
      } else if (pref === "right" && spaceRight < popW + gap) {
        chosen = spaceLeft >= popW + gap ? "left" : spaceBelow >= popH + gap ? "bottom" : "center";
      } else if (pref === "left" && spaceLeft < popW + gap) {
        chosen =
          spaceRight >= popW + gap ? "right" : spaceBelow >= popH + gap ? "bottom" : "center";
      }

      let popTop = Math.max(12, (vh - popH) / 2);
      let popLeft = Math.max(12, (vw - popW) / 2);

      if (chosen === "bottom") {
        popTop = Math.min(vh - popH - 12, top + height + gap);
        popLeft = Math.max(12, Math.min(vw - popW - 12, left + width / 2 - popW / 2));
      } else if (chosen === "top") {
        popTop = Math.max(12, top - popH - gap);
        popLeft = Math.max(12, Math.min(vw - popW - 12, left + width / 2 - popW / 2));
      } else if (chosen === "right") {
        popTop = Math.max(12, Math.min(vh - popH - 12, top + height / 2 - popH / 2));
        popLeft = Math.min(vw - popW - 12, left + width + gap);
      } else if (chosen === "left") {
        popTop = Math.max(12, Math.min(vh - popH - 12, top + height / 2 - popH / 2));
        popLeft = Math.max(12, left - popW - gap);
      }

      setPlacement(chosen);
      popEl.style.setProperty("--ovpt-tour-pop-top", `${String(Math.round(popTop))}px`);
      popEl.style.setProperty("--ovpt-tour-pop-left", `${String(Math.round(popLeft))}px`);
    }
  }, [isOpen, effectivePaused, currentStep]);

  // Scroll target into view once per step activation
  useLayoutEffect(() => {
    if (!isOpen || effectivePaused || !currentStep) return;
    const targetEl = resolveStepTarget(currentStep);
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      const reduced =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      targetEl.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
        inline: "nearest",
      });
    }
  }, [isOpen, effectivePaused, currentStep, clampedIndex]);

  // Measure and observe geometry changes (re-runs when spotlight mounts with hasTarget=true)
  useLayoutEffect(() => {
    if (!isOpen || effectivePaused || !currentStep) return undefined;
    const targetEl = resolveStepTarget(currentStep);
    updatePosition();

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updatePosition();
          })
        : null;
    if (ro) {
      if (targetEl) ro.observe(targetEl);
      if (popoverRef.current) ro.observe(popoverRef.current);
    }
    window.addEventListener("resize", updatePosition, { passive: true });
    window.addEventListener("scroll", updatePosition, { passive: true, capture: true });

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, effectivePaused, currentStep, clampedIndex, hasTarget, updatePosition]);

  // Keyboard shortcuts (Esc, ArrowLeft, ArrowRight)
  useEffect(() => {
    if (!isOpen || effectivePaused) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        skipTour();
        return;
      }
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        goNext();
      } else if (event.key === "ArrowLeft" && !isFirst) {
        event.preventDefault();
        goPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, effectivePaused, isFirst, goNext, goPrev, skipTour]);

  // Reactive triggers: click, input, selector
  useEffect(() => {
    if (!isOpen || effectivePaused || !currentStep?.reactiveTrigger) return undefined;
    const trigger = currentStep.reactiveTrigger;
    let timer: number | undefined;
    let triggered = false;

    const advanceWithFeedback = () => {
      if (triggered) return;
      triggered = true;
      setReactiveDone(true);
      timer = window.setTimeout(() => {
        goNext();
      }, 220);
    };

    if (trigger.type === "click") {
      const sel = trigger.selector ?? currentStep.target;
      const fallbackSel = currentStep.fallbackTarget;
      if (!sel && !fallbackSel) return undefined;
      const onDocClick = (event: MouseEvent) => {
        const node = event.target as Element | null;
        if (!node) return;
        if (popoverRef.current?.contains(node)) return;
        if ((sel && node.closest(sel)) || (fallbackSel && node.closest(fallbackSel))) {
          advanceWithFeedback();
        }
      };
      document.addEventListener("click", onDocClick, true);
      return () => {
        document.removeEventListener("click", onDocClick, true);
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }

    if (trigger.type === "input") {
      const sel = trigger.selector ?? currentStep.target;
      if (!sel) return undefined;
      const onDocInput = (event: Event) => {
        const node = event.target as Element | null;
        if (!node) return;
        if (popoverRef.current?.contains(node)) return;
        if (node.closest(sel)) {
          const val = (node as HTMLInputElement | HTMLTextAreaElement).value;
          if (typeof val === "string" && val.trim().length > 0) {
            advanceWithFeedback();
          }
        }
      };
      document.addEventListener("input", onDocInput, true);
      return () => {
        document.removeEventListener("input", onDocInput, true);
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }

    if (trigger.type === "selector" && typeof MutationObserver !== "undefined") {
      const check = () => {
        const candidates = document.querySelectorAll(trigger.selector);
        for (const el of candidates) {
          if (isElementVisible(el)) {
            advanceWithFeedback();
            return true;
          }
        }
        return false;
      };
      if (check()) {
        return () => {
          if (timer !== undefined) window.clearTimeout(timer);
        };
      }
      const mo = new MutationObserver(() => {
        if (check()) mo.disconnect();
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden", "style", "class", "aria-hidden", "open"],
      });
      return () => {
        mo.disconnect();
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }

    return undefined;
  }, [isOpen, effectivePaused, currentStep, goNext]);

  // Reactive trigger: route change
  const initialRouteRef = useRef<string | undefined>(undefined);
  const currentRouteRef = useRef<string | undefined>(currentRoute);
  currentRouteRef.current = currentRoute;
  useEffect(() => {
    if (!isOpen) {
      initialRouteRef.current = undefined;
      return;
    }
    initialRouteRef.current = currentRouteRef.current;
  }, [isOpen, clampedIndex]);

  useEffect(() => {
    if (
      !isOpen ||
      effectivePaused ||
      !currentStep?.reactiveTrigger ||
      currentStep.reactiveTrigger.type !== "route"
    ) {
      return undefined;
    }
    if (!currentRoute || currentRoute === initialRouteRef.current) return undefined;
    const match = currentStep.reactiveTrigger.match;
    const matched = matchesRoutePattern(currentRoute, match);
    if (matched) {
      setReactiveDone(true);
      const timer = window.setTimeout(() => {
        goNext();
      }, 220);
      return () => {
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [isOpen, effectivePaused, currentStep, currentRoute, goNext]);

  if (!isOpen || effectivePaused || !currentStep || typeof document === "undefined") {
    return null;
  }

  const content = (
    <div className="ovpt-tour-layer" data-testid="ovpt-guided-tour">
      {!hasTarget ? <div className="ovpt-tour-backdrop" aria-hidden="true" /> : null}
      {hasTarget ? (
        <div
          ref={spotlightRef}
          className="ovpt-tour-spotlight"
          data-testid="ovpt-tour-spotlight"
          aria-hidden="true"
        />
      ) : null}
      <div
        ref={popoverRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className={`ovpt-tour-popover ovpt-tour-placement-${placement}`}
        data-testid="ovpt-tour-popover"
        data-step-id={currentStep.id}
      >
        <div className="ovpt-tour-header">
          <span className="ovpt-tour-step-badge" data-testid="ovpt-tour-step-counter">
            {t("tour.stepCounter", { current: clampedIndex + 1, total: activeSteps.length })}
          </span>
          <button
            type="button"
            className="ovpt-tour-close"
            onClick={skipTour}
            aria-label={t("tour.close")}
            title={t("tour.close")}
            data-testid="ovpt-tour-close"
          >
            ×
          </button>
        </div>

        <h2 id={titleId} className="ovpt-tour-title">
          {t(currentStep.titleKey)}
        </h2>
        <p id={bodyId} className="ovpt-tour-body">
          {t(currentStep.bodyKey)}
        </p>

        {currentStep.calloutKey ? (
          <p className="ovpt-tour-callout" data-testid="ovpt-tour-callout">
            {t(currentStep.calloutKey)}
          </p>
        ) : null}

        {currentStep.hintKey ? (
          <p
            className={`ovpt-tour-hint${reactiveDone ? " is-done" : ""}`}
            aria-live="polite"
            data-testid="ovpt-tour-action-status"
          >
            {reactiveDone ? t("tour.actionDetected") : t(currentStep.hintKey)}
          </p>
        ) : null}

        <div className="ovpt-tour-footer">
          <button
            type="button"
            className="ovpt-tour-btn ovpt-tour-btn-ghost"
            onClick={skipTour}
            data-testid="ovpt-tour-skip"
          >
            {t("tour.skip")}
          </button>
          <div className="ovpt-tour-nav">
            {!isFirst ? (
              <button
                type="button"
                className="ovpt-tour-btn ovpt-tour-btn-secondary"
                onClick={goPrev}
                data-testid="ovpt-tour-prev"
              >
                {t("tour.previous")}
              </button>
            ) : null}
            <button
              type="button"
              className="ovpt-tour-btn ovpt-tour-btn-primary"
              onClick={goNext}
              data-testid="ovpt-tour-next"
            >
              {isLast ? t("tour.finish") : t("tour.next")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
