import type { ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";

export interface OvptEmptyStateProps extends OvptRequiredTestIdProps {
  readonly title: string;
  readonly description?: string;
  readonly icon?: ReactNode;
  readonly action?: ReactNode;
  readonly compact?: boolean;
  readonly className?: string;
}

export function OvptEmptyState({
  testId,
  title,
  description,
  icon,
  action,
  compact = false,
  className,
}: OvptEmptyStateProps) {
  return (
    <div
      data-testid={testId}
      className={ovptCx("ovpt-ui-empty", compact && "ovpt-ui-empty--compact", className)}
    >
      {icon ? (
        <div className="ovpt-ui-empty-icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <p className="ovpt-ui-empty-title" data-testid={`${testId}-title`}>
        {title}
      </p>
      {description ? (
        <p className="ovpt-ui-empty-desc" data-testid={`${testId}-description`}>
          {description}
        </p>
      ) : null}
      {action ? (
        <div className="ovpt-ui-empty-action" data-testid={`${testId}-action`}>
          {action}
        </div>
      ) : null}
    </div>
  );
}
