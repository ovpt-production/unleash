import type { ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps, type OvptTone } from "./types";

export interface OvptToastProps extends OvptRequiredTestIdProps {
  readonly title: string;
  readonly description?: string;
  readonly tone?: OvptTone;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly action?: ReactNode;
  readonly className?: string;
}

export function OvptToast({
  testId,
  title,
  description,
  tone = "neutral",
  onDismiss,
  dismissLabel,
  action,
  className,
}: OvptToastProps) {
  const isUrgent = tone === "danger" || tone === "warning";

  return (
    <div
      data-testid={testId}
      data-tone={tone}
      role={isUrgent ? "alert" : "status"}
      aria-live={isUrgent ? "assertive" : "polite"}
      className={ovptCx("ovpt-ui-toast", tone !== "neutral" && `ovpt-ui-toast--${tone}`, className)}
    >
      <div className="ovpt-ui-toast-body">
        <p className="ovpt-ui-toast-title" data-testid={`${testId}-title`}>
          {title}
        </p>
        {description ? (
          <p className="ovpt-ui-toast-desc" data-testid={`${testId}-description`}>
            {description}
          </p>
        ) : null}
      </div>
      {action || onDismiss ? (
        <div className="ovpt-ui-toast-actions">
          {action}
          {onDismiss ? (
            <button
              type="button"
              data-testid={`${testId}-dismiss`}
              className="ovpt-ui-icon-btn"
              aria-label={dismissLabel}
              onClick={onDismiss}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M4 4L12 12M12 4L4 12"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
