// SPDX-License-Identifier: Apache-2.0
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { ovptCx } from "../ovpt-ui/types";

export type UiFileInputProps = Omit<ComponentPropsWithoutRef<"input">, "type"> & {
  readonly "data-testid"?: string;
};

export const UiFileInput = forwardRef<HTMLInputElement, UiFileInputProps>(function UiFileInput(
  { className, "data-testid": dataTestId, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      type="file"
      data-testid={dataTestId ?? "ui-file-input"}
      className={ovptCx("ovpt-ui-file-input", className)}
      {...rest}
    />
  );
});
