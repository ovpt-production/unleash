// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useRef, useState } from "react";
import { ShieldCheck, UserCheck } from "lucide-react";
import type { WebAuthMode, WebAuthStatus } from "../../ipc/webBridge";
import { resolveHumanActor } from "./humanIdentity";
import { TechnicalDetails } from "./TechnicalDetails";

function formatAuthModeLabel(mode: WebAuthMode): string {
  switch (mode) {
    case "none":
      return "Sans authentification";
    case "one_time_code":
      return "Code à usage unique";
    case "password":
      return "Compte opérateur";
    case "oidc":
      return "Connexion unique SSO";
    case "trusted_proxy":
      return "Proxy de confiance";
    case "persistent_confined_ui":
      return "Passerelle AI-Guard";
  }
}

export function HumanUserChip({ session }: { readonly session: WebAuthStatus }) {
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
        title={`Compte connecté · ${actor.displayName}`}
        aria-label={`Compte connecté : ${actor.displayName}`}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <span className="ui-user-avatar" aria-hidden="true">
          {actor.initials}
        </span>
        <span className="ui-user-name">{actor.displayName}</span>
      </button>
      {open ? (
        <section
          id={menuId}
          className="ui-user-menu"
          aria-label="Session utilisateur"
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
            Session sécurisée protégée côté serveur.
          </p>
          {actor.technicalId ? (
            <TechnicalDetails
              title="Détails techniques"
              entries={[
                {
                  label: "Identifiant du compte",
                  value: actor.technicalId,
                  copyable: true,
                },
                {
                  label: "Mode d’authentification",
                  value: formatAuthModeLabel(session.auth_mode),
                  mono: false,
                },
              ]}
            />
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
