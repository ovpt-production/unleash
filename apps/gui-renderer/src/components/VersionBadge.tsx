// SPDX-License-Identifier: Apache-2.0
// Badge discret de version CalVer + popover « À propos / Version » (OVPT-VERSION-1).

import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Info, X } from "lucide-react";
import {
  UNKNOWN_REVISION,
  UNLEASH_PRODUCT_DISPLAY,
  formatRevisionDisplay,
  formatVersionClipboardText,
  normalizeGitRevision,
  type ProductVersionInfo,
} from "../ipc/version";
import { t, useI18n } from "../i18n";

export type VersionBadgeProps = {
  readonly version: ProductVersionInfo;
};

export const VersionBadge = memo(function VersionBadge({ version }: VersionBadgeProps) {
  useI18n();
  const [open, setOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const copyReqIdRef = useRef(0);
  const versionKey = `${version.product}|${version.release}|${version.version}|${version.revision}`;
  const versionKeyRef = useRef(versionKey);
  versionKeyRef.current = versionKey;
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyReqIdRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    copyReqIdRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState("idle");
  }, [versionKey]);

  const handleCopy = useCallback(async () => {
    const reqId = ++copyReqIdRef.current;
    const targetVersionKey = versionKey;
    const payload = formatVersionClipboardText(version);
    try {
      const clipboard =
        typeof navigator !== "undefined"
          ? (navigator as { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard
          : undefined;
      if (clipboard && typeof clipboard.writeText === "function") {
        await clipboard.writeText(payload);
        if (
          !mountedRef.current ||
          copyReqIdRef.current !== reqId ||
          versionKeyRef.current !== targetVersionKey
        ) {
          return;
        }
        setCopyState("copied");
      } else {
        if (
          !mountedRef.current ||
          copyReqIdRef.current !== reqId ||
          versionKeyRef.current !== targetVersionKey
        ) {
          return;
        }
        setCopyState("error");
      }
    } catch {
      if (
        !mountedRef.current ||
        copyReqIdRef.current !== reqId ||
        versionKeyRef.current !== targetVersionKey
      ) {
        return;
      }
      setCopyState("error");
    }
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current && copyReqIdRef.current === reqId) {
        setCopyState("idle");
      }
    }, 2500);
  }, [version, versionKey]);

  const revisionDisplay =
    normalizeGitRevision(version.revision) === UNKNOWN_REVISION
      ? t("ui.components.VersionBadge.non_renseignee")
      : formatRevisionDisplay(version.revision);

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
        aria-label={t("ui.components.VersionBadge.a_propos_version_p0_200055", {
          p0: version.release,
        })}
        title={t("ui.components.VersionBadge.p0_p1_cliquer_pour_les_detai_efb616", {
          p0: UNLEASH_PRODUCT_DISPLAY,
          p1: version.release,
        })}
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
              {t("ui.components.VersionBadge.a_propos_version_8fecb7")}{" "}
            </h2>
            <button
              type="button"
              className="ovpt-version-popover-close"
              data-testid="ovpt-version-close"
              aria-label={t("ui.components.VersionBadge.fermer_les_informations_de_v_e2126c")}
              onClick={() => {
                closePopover(true);
              }}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <dl className="ovpt-version-meta">
            <div className="ovpt-version-meta-row">
              <dt>{t("ui.components.VersionBadge.produit")}</dt>
              <dd data-testid="ovpt-version-product">{UNLEASH_PRODUCT_DISPLAY}</dd>
            </div>
            <div className="ovpt-version-meta-row">
              <dt>{t("ui.components.VersionBadge.version_2da600")}</dt>
              <dd className="mono" data-testid="ovpt-version-release">
                {version.release}
              </dd>
            </div>
            <div className="ovpt-version-meta-row">
              <dt>{t("ui.components.VersionBadge.revision_d6cbfa")}</dt>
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
                  ? t("ui.components.VersionBadge.copie_b3ae01")
                  : copyState === "error"
                    ? t("ui.components.VersionBadge.copie_indisponible_88ea60")
                    : t("ui.components.VersionBadge.copier_la_version_e20165")}
              </span>
            </button>
            <span
              className="sr-only"
              role="status"
              aria-live="polite"
              data-testid="ovpt-version-copy-status"
            >
              {copyState === "copied"
                ? t("ui.components.VersionBadge.informations_de_version_copi_6c6282", {
                    p0: formatVersionClipboardText(version),
                  })
                : copyState === "error"
                  ? t("ui.components.VersionBadge.impossible_de_copier_les_inf_425267")
                  : ""}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
});
