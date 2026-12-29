// SPDX-License-Identifier: Apache-2.0
// Badge discret de version CalVer + popover « À propos / Version » (OVPT-VERSION-1).

import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Info, X } from "lucide-react";
import {
  UNLEASH_PRODUCT_DISPLAY,
  formatRevisionDisplay,
  formatVersionClipboardText,
  type ProductVersionInfo,
} from "../ipc/version";

export type VersionBadgeProps = {
  readonly version: ProductVersionInfo;
};

export const VersionBadge = memo(function VersionBadge({ version }: VersionBadgeProps) {
  const [open, setOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popoverId = useId();
  const titleId = useId();

  const closePopover = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePopover(true);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        containerRef.current &&
        target instanceof Node &&
        !containerRef.current.contains(target)
      ) {
        closePopover(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [closePopover, open]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    const payload = formatVersionClipboardText(version);
    try {
      const clipboard =
        typeof navigator !== "undefined"
          ? (navigator as { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard
          : undefined;
      if (clipboard && typeof clipboard.writeText === "function") {
        await clipboard.writeText(payload);
        setCopyState("copied");
      } else {
        setCopyState("error");
      }
    } catch {
      setCopyState("error");
    }
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopyState("idle");
    }, 2500);
  }, [version]);

  const revisionDisplay = formatRevisionDisplay(version.revision);

  return (
    <div ref={containerRef} className="ovpt-version-widget">
      <button
        ref={triggerRef}
        type="button"
        className="ovpt-version-badge"
        data-testid="ovpt-version-badge"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        aria-label={`À propos · Version ${version.release}`}
        title={`${UNLEASH_PRODUCT_DISPLAY} · ${version.release} — Cliquer pour les détails de version`}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <span className="ovpt-version-badge-dot" aria-hidden="true" />
        <span className="ovpt-version-badge-tag">{version.release}</span>
        <Info size={13} strokeWidth={1.9} aria-hidden="true" className="ovpt-version-badge-icon" />
      </button>

      {open ? (
        <div
          id={popoverId}
          role="dialog"
          aria-labelledby={titleId}
          className="ovpt-version-popover"
          data-testid="ovpt-version-popover"
        >
          <div className="ovpt-version-popover-head">
            <h2 id={titleId} className="ovpt-version-popover-title">
              À propos · Version
            </h2>
            <button
              type="button"
              className="ovpt-version-popover-close"
              aria-label="Fermer les informations de version"
              onClick={() => {
                closePopover(true);
              }}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <dl className="ovpt-version-meta">
            <div className="ovpt-version-meta-row">
              <dt>Produit</dt>
              <dd data-testid="ovpt-version-product">{UNLEASH_PRODUCT_DISPLAY}</dd>
            </div>
            <div className="ovpt-version-meta-row">
              <dt>Version</dt>
              <dd className="mono" data-testid="ovpt-version-release">
                {version.release}
              </dd>
            </div>
            <div className="ovpt-version-meta-row">
              <dt>Révision</dt>
              <dd className="mono" data-testid="ovpt-version-revision">
                {revisionDisplay}
              </dd>
            </div>
          </dl>
          <div className="ovpt-version-popover-actions">
            <button
              type="button"
              className="ovpt-version-copy-btn"
              data-testid="ovpt-version-copy"
              onClick={() => {
                void handleCopy();
              }}
            >
              {copyState === "copied" ? (
                <Check size={14} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Copy size={14} strokeWidth={2} aria-hidden="true" />
              )}
              <span>
                {copyState === "copied"
                  ? "Copié"
                  : copyState === "error"
                    ? "Copie indisponible"
                    : "Copier la version"}
              </span>
            </button>
            <span className="sr-only" role="status" aria-live="polite">
              {copyState === "copied"
                ? `Informations de version copiées : ${formatVersionClipboardText(version)}`
                : copyState === "error"
                  ? "Impossible de copier les informations de version."
                  : ""}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
});
