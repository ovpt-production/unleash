import { useEffect, useId, useRef, type ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps, type OvptSize } from "./types";

export interface OvptDrawerProps extends OvptRequiredTestIdProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly closeLabel: string;
  readonly side?: "right" | "left";
  readonly size?: OvptSize;
  readonly headerActions?: ReactNode;
  readonly footer?: ReactNode;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function OvptDrawer({
  testId,
  open,
  onClose,
  title,
  subtitle,
  closeLabel,
  side = "right",
  size = "md",
  headerActions,
  footer,
  closeOnBackdrop = true,
  closeOnEscape = true,
  className,
  children,
}: OvptDrawerProps) {
  const titleId = useId();
  const subtitleId = useId();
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
    <div
      className={ovptCx(
        "ovpt-ui-overlay",
        side === "left" ? "ovpt-ui-overlay--drawer-left" : "ovpt-ui-overlay--drawer-right",
      )}
      data-testid={`${testId}-overlay`}
    >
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
        aria-describedby={subtitle ? subtitleId : undefined}
        data-testid={testId}
        className={ovptCx(
          "ovpt-ui-drawer",
          `ovpt-ui-drawer--${size}`,
          side === "left" && "ovpt-ui-drawer--left",
          className,
        )}
      >
        <div className="ovpt-ui-dialog-header">
          <div className="ovpt-ui-dialog-heading">
            <h2 id={titleId} className="ovpt-ui-dialog-title" data-testid={`${testId}-title`}>
              {title}
            </h2>
            {subtitle ? (
              <p id={subtitleId} className="ovpt-ui-dialog-desc" data-testid={`${testId}-subtitle`}>
                {subtitle}
              </p>
            ) : null}
          </div>
          <div className="ovpt-ui-dialog-header-actions">
            {headerActions}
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
