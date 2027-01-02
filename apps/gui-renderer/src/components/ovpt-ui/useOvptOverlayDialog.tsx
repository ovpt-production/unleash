import { useEffect, useRef, type RefObject } from "react";
import type { OvptRequiredTestIdProps } from "./types";

interface UseOvptOverlayDialogOptions {
  readonly open: boolean;
  readonly closeOnEscape: boolean;
  readonly onClose: () => void;
}

const activeOverlayStack: symbol[] = [];

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function getDialogFocusableElements(dialog: HTMLElement): HTMLElement[] {
  const candidates = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (el.tabIndex < 0) {
      return false;
    }
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

export function useOvptOverlayDialog({
  open,
  closeOnEscape,
  onClose,
}: UseOvptOverlayDialogOptions): RefObject<HTMLButtonElement | null> {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const closeOnEscapeRef = useRef(closeOnEscape);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("ovpt-overlay");
  }
  onCloseRef.current = onClose;
  closeOnEscapeRef.current = closeOnEscape;

  useEffect(() => {
    if (!open) {
      return;
    }
    const token = tokenRef.current;
    if (token !== null) {
      activeOverlayStack.push(token);
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (token === null || activeOverlayStack[activeOverlayStack.length - 1] !== token) {
        return;
      }
      if (event.key === "Escape" && closeOnEscapeRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab") {
        const dialog = closeBtnRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null;
        if (!dialog) {
          return;
        }
        const focusables = getDialogFocusableElements(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (!current || !dialog.contains(current)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        } else if (event.shiftKey && current === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && current === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      if (token !== null) {
        const idx = activeOverlayStack.lastIndexOf(token);
        if (idx >= 0) {
          activeOverlayStack.splice(idx, 1);
        }
      }
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, [open]);

  return closeBtnRef;
}

interface OvptOverlayScrimProps extends OvptRequiredTestIdProps {
  readonly closeLabel: string;
  readonly closeOnBackdrop: boolean;
  readonly onClose: () => void;
}

export function OvptOverlayScrim({
  testId,
  closeLabel,
  closeOnBackdrop,
  onClose,
}: OvptOverlayScrimProps) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={closeLabel}
      data-testid={`${testId}-backdrop`}
      className="ovpt-ui-scrim"
      onClick={() => {
        if (closeOnBackdrop) {
          onClose();
        }
      }}
    />
  );
}

interface OvptOverlayCloseButtonProps extends OvptRequiredTestIdProps {
  readonly closeBtnRef: RefObject<HTMLButtonElement | null>;
  readonly closeLabel: string;
  readonly onClose: () => void;
}

export function OvptOverlayCloseButton({
  testId,
  closeBtnRef,
  closeLabel,
  onClose,
}: OvptOverlayCloseButtonProps) {
  return (
    <button
      ref={closeBtnRef}
      type="button"
      data-testid={`${testId}-close`}
      className="ovpt-ui-icon-btn"
      aria-label={closeLabel}
      onClick={onClose}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M4 4L12 12M12 4L4 12"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );
}
