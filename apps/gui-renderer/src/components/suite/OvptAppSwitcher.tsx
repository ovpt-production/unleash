// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { TranslationParams } from "../../i18n";
import {
  resolveOvptSuiteContext,
  type OvptAppId,
  type OvptSuiteOverrides,
} from "./ovptSuiteContext";
import "./OvptAppSwitcher.css";

export interface OvptAppSwitcherProps {
  readonly currentApp: OvptAppId;
  readonly t: (key: string, params?: TranslationParams) => string;
  readonly overrides?: OvptSuiteOverrides;
  readonly locationOverride?: Pick<Location, "protocol" | "hostname" | "port">;
  readonly pendingCount?: number;
  readonly className?: string;
}

const APP_LABEL_KEYS: Readonly<
  Record<OvptAppId, { readonly name: string; readonly desc: string }>
> = {
  dam: { name: "suite.apps.dam.name", desc: "suite.apps.dam.desc" },
  scribe: { name: "suite.apps.scribe.name", desc: "suite.apps.scribe.desc" },
  aifm: { name: "suite.apps.aifm.name", desc: "suite.apps.aifm.desc" },
  hector: { name: "suite.apps.hector.name", desc: "suite.apps.hector.desc" },
  "ai-guard": { name: "suite.apps.aiGuard.name", desc: "suite.apps.aiGuard.desc" },
  unleash: { name: "suite.apps.unleash.name", desc: "suite.apps.unleash.desc" },
  "ops-console": { name: "suite.apps.opsConsole.name", desc: "suite.apps.opsConsole.desc" },
};

function isTauriDesktopRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function OvptAppSwitcher({
  currentApp,
  t,
  overrides,
  locationOverride,
  pendingCount = 0,
  className,
}: OvptAppSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const ctx = useMemo(
    () =>
      resolveOvptSuiteContext({
        currentApp,
        ...(overrides ? { overrides } : {}),
        ...(locationOverride ? { location: locationOverride } : {}),
      }),
    [currentApp, locationOverride, overrides],
  );

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onClickOutside = (event: PointerEvent): void => {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onClickOutside);
    };
  }, [open]);

  if (isTauriDesktopRuntime() && !overrides) {
    return null;
  }
  if (ctx.apps.length === 0 && !ctx.portalUrl) {
    return null;
  }

  return (
    <div ref={rootRef} className={`ovpt-suite-switcher${className ? ` ${className}` : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        className="ovpt-suite-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("suite.switcher.label")}
        title={t("suite.switcher.label")}
        data-testid="ovpt-app-switcher-trigger"
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <rect x="1.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="1.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="1.5" y="11.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="11.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="11.5" width="3" height="3" rx="0.7" />
        </svg>
        {pendingCount > 0 ? (
          <span
            className="ovpt-suite-switcher-badge"
            data-testid="ovpt-app-switcher-badge"
            aria-label={t("m321.switcher.pendingBadge", { count: String(pendingCount) })}
          >
            {pendingCount > 99 ? "99+" : String(pendingCount)}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          id={menuId}
          role="menu"
          className="ovpt-suite-switcher-menu"
          data-testid="ovpt-app-switcher-menu"
        >
          <div className="ovpt-suite-switcher-head">
            <span className="ovpt-suite-switcher-title">{t("suite.switcher.title")}</span>
            <span className="ovpt-suite-switcher-lane">{t(`suite.lane.${ctx.lane}`)}</span>
          </div>

          <div className="ovpt-suite-switcher-grid">
            {ctx.apps.map((app) => {
              const keys = APP_LABEL_KEYS[app.id];
              return (
                <a
                  key={app.id}
                  role="menuitem"
                  href={app.url}
                  data-testid={`ovpt-app-link-${app.id}`}
                  className={`ovpt-suite-switcher-item${app.current ? " is-current" : ""}`}
                  aria-current={app.current ? "page" : undefined}
                  onClick={() => {
                    setOpen(false);
                  }}
                >
                  <span className="ovpt-suite-switcher-app-name" translate="no">
                    {t(keys.name)}
                    {app.current && pendingCount > 0 ? (
                      <span
                        className="ovpt-suite-switcher-item-badge"
                        data-testid={`ovpt-app-badge-${app.id}`}
                      >
                        {String(pendingCount)}
                      </span>
                    ) : null}
                  </span>
                  <span className="ovpt-suite-switcher-app-desc">{t(keys.desc)}</span>
                </a>
              );
            })}
          </div>

          {ctx.portalUrl ? (
            <div className="ovpt-suite-switcher-foot">
              <a
                role="menuitem"
                href={ctx.portalUrl}
                className="ovpt-suite-switcher-portal"
                data-testid="ovpt-app-switcher-portal-link"
                onClick={() => {
                  setOpen(false);
                }}
              >
                {t("suite.switcher.backToPortal")}
              </a>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
