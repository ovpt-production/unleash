import { useId, type ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps, type OvptSize } from "./types";
import {
  OvptOverlayCloseButton,
  OvptOverlayScrim,
  useOvptOverlayDialog,
} from "./useOvptOverlayDialog";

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
  const closeBtnRef = useOvptOverlayDialog({ open, closeOnEscape, onClose });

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
      <OvptOverlayScrim
        testId={testId}
        closeLabel={closeLabel}
        closeOnBackdrop={closeOnBackdrop}
        onClose={onClose}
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
            <OvptOverlayCloseButton
              testId={testId}
              closeBtnRef={closeBtnRef}
              closeLabel={closeLabel}
              onClose={onClose}
            />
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
