import { ovptCx, type OvptRequiredTestIdProps, type OvptTone } from "./types";

export interface OvptStatusBadgeProps extends OvptRequiredTestIdProps {
  readonly label: string;
  readonly tone?: OvptTone;
  readonly dot?: boolean;
  readonly size?: "sm" | "md";
  readonly title?: string;
  readonly className?: string;
}

export function OvptStatusBadge({
  testId,
  label,
  tone = "neutral",
  dot = false,
  size = "sm",
  title,
  className,
}: OvptStatusBadgeProps) {
  return (
    <span
      data-testid={testId}
      data-tone={tone}
      title={title}
      className={ovptCx(
        "ovpt-ui-badge",
        `ovpt-ui-badge--${size}`,
        tone !== "neutral" && `ovpt-ui-badge--${tone}`,
        className,
      )}
    >
      {dot ? (
        <span className="ovpt-ui-badge-dot" data-testid={`${testId}-dot`} aria-hidden="true" />
      ) : null}
      <span>{label}</span>
    </span>
  );
}
