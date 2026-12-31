// SPDX-License-Identifier: Apache-2.0

import { Component, type ReactNode } from "react";
import { Button } from "react-aria-components";
import { useI18n } from "../i18n";
import { resetFailedLazySpaces } from "../spaces/lazySpaces";

type SpaceErrorBoundaryProps = {
  spaceLabel?: string;
  resetKey?: string | number;
  onReturnHome?: () => void;
  children: ReactNode;
};

type SpaceErrorBoundaryState = {
  error: Error | null;
};

function SpaceErrorFallback({
  spaceLabel,
  errorMessage,
  onRetry,
  onReturnHome,
}: {
  readonly spaceLabel?: string;
  readonly errorMessage: string;
  readonly onRetry: () => void;
  readonly onReturnHome?: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="space-error-boundary" role="alert" data-testid="space-error-boundary-alert">
      <h2>
        {spaceLabel
          ? t("errorBoundary.titleWithSpace", { space: spaceLabel })
          : t("errorBoundary.titleGeneric")}
      </h2>
      <p className="space-error-boundary-detail">{t("errorBoundary.detail")}</p>
      <div className="space-error-boundary-actions">
        <Button
          className="control-button control-button-primary"
          data-testid="space-error-boundary-btn-retry"
          onPress={onRetry}
        >
          {t("errorBoundary.retry")}
        </Button>
        {onReturnHome ? (
          <Button
            className="control-button"
            data-testid="space-error-boundary-btn-return-home"
            onPress={onReturnHome}
          >
            {t("errorBoundary.returnHome")}
          </Button>
        ) : null}
      </div>
      {errorMessage ? (
        <details className="space-muted">
          <summary data-testid="space-error-boundary-disclosure-details">
            {t("errorBoundary.technicalDetails")}
          </summary>
          <code className="mono">{errorMessage}</code>
        </details>
      ) : null}
    </section>
  );
}

export class SpaceErrorBoundary extends Component<
  SpaceErrorBoundaryProps,
  SpaceErrorBoundaryState
> {
  override state: SpaceErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): SpaceErrorBoundaryState {
    return { error };
  }

  override componentDidUpdate(prevProps: SpaceErrorBoundaryProps): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override componentDidCatch(): void {
    // Error captured in state for user-facing recovery without polluting console/DOM secrets.
  }

  private readonly handleRetry = (): void => {
    resetFailedLazySpaces();
    this.setState({ error: null });
  };

  private readonly handleReturnHome = (): void => {
    this.setState({ error: null });
    this.props.onReturnHome?.();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    return (
      <SpaceErrorFallback
        {...(this.props.spaceLabel ? { spaceLabel: this.props.spaceLabel } : {})}
        errorMessage={error.message}
        onRetry={this.handleRetry}
        {...(this.props.onReturnHome ? { onReturnHome: this.handleReturnHome } : {})}
      />
    );
  }
}
