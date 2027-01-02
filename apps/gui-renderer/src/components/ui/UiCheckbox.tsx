// SPDX-License-Identifier: Apache-2.0
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { ovptCx } from "../ovpt-ui/types";

export type UiCheckboxProps = Omit<ComponentPropsWithoutRef<"input">, "type"> & {
  readonly "data-testid"?: string;
};

export const UiCheckbox = forwardRef<HTMLInputElement, UiCheckboxProps>(function UiCheckbox(
  { className, "data-testid": dataTestId, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      type="checkbox"
      data-testid={dataTestId ?? "ui-checkbox"}
      className={ovptCx("ovpt-ui-checkbox-control", className)}
      {...rest}
    />
  );
});
