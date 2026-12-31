import { useEffect, useRef, type RefObject } from "react";
import type { OvptRequiredTestIdProps } from "./types";

interface UseOvptOverlayDialogOptions {
  readonly open: boolean;
  readonly closeOnEscape: boolean;
  readonly onClose: () => void;
}

export function useOvptOverlayDialog({
  open,
  closeOnEscape,
  onClose,
}: UseOvptOverlayDialogOptions): RefObject<HTMLButtonElement | null> {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && closeOnEscape) {
        event.preventDefault();
        onClose();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [open, closeOnEscape, onClose]);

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
