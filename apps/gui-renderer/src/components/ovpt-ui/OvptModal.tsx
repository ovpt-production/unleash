import { useEffect, useId, useRef, type ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";

export interface OvptModalProps extends OvptRequiredTestIdProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string;
  readonly closeLabel: string;
  readonly size?: "sm" | "md" | "lg" | "xl";
  readonly footer?: ReactNode;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function OvptModal({
  testId,
  open,
  onClose,
  title,
  description,
  closeLabel,
  size = "md",
  footer,
  closeOnBackdrop = true,
  closeOnEscape = true,
  className,
  children,
}: OvptModalProps) {
  const titleId = useId();
  const descId = useId();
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

  if (!open) {
    return null;
  }

  return (
    <div className="ovpt-ui-overlay" data-testid={`${testId}-overlay`}>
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
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        data-testid={testId}
        className={ovptCx("ovpt-ui-modal", `ovpt-ui-modal--${size}`, className)}
      >
        <div className="ovpt-ui-dialog-header">
          <div className="ovpt-ui-dialog-heading">
            <h2 id={titleId} className="ovpt-ui-dialog-title" data-testid={`${testId}-title`}>
              {title}
            </h2>
            {description ? (
              <p id={descId} className="ovpt-ui-dialog-desc" data-testid={`${testId}-description`}>
                {description}
              </p>
            ) : null}
          </div>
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
        </div>
        <div className="ovpt-ui-dialog-body" data-testid={`${testId}-body`}>
          {children}
        </div>
        {footer ? (
          <div className="ovpt-ui-dialog-footer" data-testid={`${testId}-footer`}>
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}
