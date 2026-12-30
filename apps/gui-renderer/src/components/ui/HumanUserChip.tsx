// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, LogOut, ShieldCheck, UserCheck } from "lucide-react";
import type { WebAuthMode, WebAuthStatus } from "../../ipc/webBridge";
import { resolveHumanActor } from "./humanIdentity";
import { TechnicalDetails } from "./TechnicalDetails";
import { useI18n } from "../../i18n";

export function HumanUserChip({
  session,
  onLogout,
  loggingOut,
}: {
  readonly session: WebAuthStatus;
  readonly onLogout?: () => void;
  readonly loggingOut?: boolean;
}) {
  const { t } = useI18n();
  const formatAuthModeLabel = (mode: WebAuthMode): string => t(`userMenu.authMode.${mode}`);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const actor = resolveHumanActor(session);

  useEffect(() => {
    if (!open) {
      return;
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    function closeOnOutsidePointerDown(event: PointerEvent) {
      const container = containerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setOpen(false);
      }
    }
    function closeOnOutsideFocusIn(event: FocusEvent) {
      const container = containerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setOpen(false);
      }
    }
    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    document.addEventListener("focusin", closeOnOutsideFocusIn);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
      document.removeEventListener("focusin", closeOnOutsideFocusIn);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="ui-user-popover">
      <button
        ref={triggerRef}
        type="button"
        className="ui-user-chip"
        data-testid="remote-actor-badge"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={t("ui.components.ui.HumanUserChip.compte_connecte_p0_db5168", {
          p0: actor.displayName,
        })}
        aria-label={t("ui.components.ui.HumanUserChip.compte_connecte_p0_e7d1fa", {
          p0: actor.displayName,
        })}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <span className="ui-user-avatar" aria-hidden="true">
          {actor.initials}
        </span>
        <span className="ui-user-name">{actor.displayName}</span>
        <ChevronDown size={13} strokeWidth={2} className="ui-user-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <section
          id={menuId}
          className="ui-user-menu"
          aria-label={t("ui.components.ui.HumanUserChip.session_utilisateur_075592")}
          data-testid="human-user-menu"
        >
          <div className="ui-user-menu-head">
            <span className="ui-user-avatar ui-user-avatar-lg" aria-hidden="true">
              {actor.initials}
            </span>
            <div className="ui-user-menu-meta">
              <strong>{actor.displayName}</strong>
              <span className="ui-user-menu-mode">
                <UserCheck size={13} strokeWidth={1.85} aria-hidden="true" />
                {formatAuthModeLabel(session.auth_mode)}
              </span>
            </div>
          </div>
          <p className="ui-user-menu-note">
            <ShieldCheck size={13} strokeWidth={1.85} aria-hidden="true" />
            {t("ui.components.ui.HumanUserChip.session_securisee_protegee_c_022ca6")}
          </p>
          {actor.technicalId ? (
            <TechnicalDetails
              title={t("topbar.technicalDetails")}
              entries={[
                {
                  label: t("userMenu.accountId"),
                  value: actor.technicalId,
                  copyable: true,
                },
                {
                  label: t("userMenu.authMode"),
                  value: formatAuthModeLabel(session.auth_mode),
                  mono: false,
                },
              ]}
            />
          ) : null}
          {session.auth_mode === "trusted_proxy" ? (
            <div className="ui-user-menu-footer">
              <span className="remote-proxy-session-note" data-testid="remote-proxy-session-note">
                {t("topbar.proxySessionNote")}
              </span>
            </div>
          ) : session.auth_mode === "persistent_confined_ui" ? (
            !session.persistent_workspace ? (
              <div className="ui-user-menu-footer">
                <span className="remote-proxy-session-note" data-testid="remote-proxy-session-note">
                  {t("topbar.confinedShort")}
                </span>
              </div>
            ) : null
          ) : onLogout ? (
            <div className="ui-user-menu-footer">
              <button
                type="button"
                className="control-button remote-logout-button ui-user-menu-logout"
                data-testid="remote-logout-button"
                aria-label={loggingOut === true ? t("topbar.signingOutAria") : t("topbar.signOut")}
                title={loggingOut === true ? t("topbar.signingOut") : t("topbar.signOut")}
                disabled={loggingOut === true}
                onClick={() => {
                  setOpen(false);
                  onLogout();
                }}
              >
                <LogOut size={15} strokeWidth={1.85} aria-hidden="true" />
                <span className="remote-logout-label">
                  {loggingOut === true ? t("topbar.signingOut") : t("topbar.signOut")}
                </span>
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
