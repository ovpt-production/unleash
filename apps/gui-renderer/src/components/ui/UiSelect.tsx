// SPDX-License-Identifier: Apache-2.0
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { ovptCx } from "../ovpt-ui/types";

export type UiSelectProps = ComponentPropsWithoutRef<"select"> & {
  readonly "data-testid"?: string;
};

export const UiSelect = forwardRef<HTMLSelectElement, UiSelectProps>(function UiSelect(
  { className, children, "data-testid": dataTestId, ...rest },
  ref,
) {
  return (
    <select
      ref={ref}
      data-testid={dataTestId ?? "ui-select"}
      className={ovptCx("ovpt-select ovpt-ui-select-control", className)}
      {...rest}
    >
      {children}
    </select>
  );
});
