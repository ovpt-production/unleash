import { useId, type ReactNode } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types";
import {
  OvptOverlayCloseButton,
  OvptOverlayScrim,
  useOvptOverlayDialog,
} from "./useOvptOverlayDialog";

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
  const closeBtnRef = useOvptOverlayDialog({ open, closeOnEscape, onClose });

  if (!open) {
    return null;
  }

  return (
    <div className="ovpt-ui-overlay" data-testid={`${testId}-overlay`}>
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
          <OvptOverlayCloseButton
            testId={testId}
            closeBtnRef={closeBtnRef}
            closeLabel={closeLabel}
            onClose={onClose}
          />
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
