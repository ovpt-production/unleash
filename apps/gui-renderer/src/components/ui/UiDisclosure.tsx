// SPDX-License-Identifier: Apache-2.0
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { ovptCx } from "../ovpt-ui/types";

export type UiDisclosureProps = ComponentPropsWithoutRef<"details"> & {
  readonly "data-testid"?: string;
};
export type UiDisclosureSummaryProps = ComponentPropsWithoutRef<"summary"> & {
  readonly "data-testid"?: string;
};

export const UiDisclosure = forwardRef<HTMLDetailsElement, UiDisclosureProps>(function UiDisclosure(
  { className, children, ...rest },
  ref,
) {
  const hasBase =
    typeof className === "string" && className.split(/\s+/).includes("ovpt-disclosure");
  return (
    <details ref={ref} className={ovptCx(!hasBase && "ovpt-disclosure", className)} {...rest}>
      {children}
    </details>
  );
});

export function UiDisclosureSummary({
  children,
  "data-testid": dataTestId,
  ...rest
}: UiDisclosureSummaryProps) {
  return (
    <summary data-testid={dataTestId ?? "ui-disclosure-summary"} {...rest}>
      {children}
    </summary>
  );
}
