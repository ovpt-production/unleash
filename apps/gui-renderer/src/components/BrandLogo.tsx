// SPDX-License-Identifier: Apache-2.0
import type { ThemeMode } from "../ipc/types";
import { readWebBasePath, sanitizeWebBasePath } from "../ipc/webBridge";

export type BrandLogoSize = "sm" | "md" | "lg";

export type BrandLogoProps = {
  readonly theme: ThemeMode;
  readonly size?: BrandLogoSize;
  readonly className?: string;
  readonly showProductLabel?: boolean;
  readonly basePath?: string;
};

// Official asset intrinsic dimensions: 695 x 128 px (ovpt.official-logos.v3).
const LOGO_DIMENSIONS: Readonly<
  Record<BrandLogoSize, { readonly width: number; readonly height: number }>
> = {
  sm: { width: 130, height: 24 },
  md: { width: 174, height: 32 },
  lg: { width: 239, height: 44 },
};

export function BrandLogo({
  theme,
  size = "md",
  className,
  showProductLabel = false,
  basePath,
}: BrandLogoProps) {
  const resolvedBasePath =
    basePath !== undefined ? sanitizeWebBasePath(basePath) : readWebBasePath();
  const variant: ThemeMode = theme === "dark" ? "dark" : "light";
  const { width, height } = LOGO_DIMENSIONS[size];
  const webpSrc = `${resolvedBasePath}/logos/unleash-${variant}.webp`;
  const pngSrc = `${resolvedBasePath}/logos/unleash-${variant}.png`;
  const classes = ["ovpt-brand-logo", `ovpt-brand-logo--${size}`, className]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");

  return (
    <span className={classes} data-theme-variant={variant} data-size={size}>
      <picture className="ovpt-brand-logo__picture">
        <source srcSet={webpSrc} type="image/webp" />
        <img
          src={pngSrc}
          alt="OVPT · Unleash"
          width={width}
          height={height}
          decoding="async"
          className="ovpt-brand-logo__img"
        />
      </picture>
      {showProductLabel ? (
        <span className="ovpt-brand-logo__label" aria-hidden="true">
          Unleash
        </span>
      ) : null}
    </span>
  );
}
