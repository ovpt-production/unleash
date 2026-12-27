// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useToast } from "./ToastProvider";

export function CopyIdButton({
  value,
  label = "Copier l’ID",
  ariaLabel,
  compact = false,
}: {
  readonly value: string;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const { notify } = useToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async (): Promise<void> => {
    const clipboard =
      typeof navigator !== "undefined"
        ? (navigator as { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard
        : undefined;
    const isInsecureContext = typeof window !== "undefined" && !window.isSecureContext;
    if (!clipboard?.writeText) {
      notify({
        title: "Copie indisponible",
        description: isInsecureContext
          ? "Le presse-papiers automatique requiert une connexion sécurisée (HTTPS ou localhost). Sélectionnez la valeur manuellement pour la copier."
          : "Le presse-papiers automatique est indisponible dans cet environnement. Sélectionnez la valeur manuellement pour la copier.",
        tone: "attention",
      });
      return;
    }
    try {
      await clipboard.writeText(value);
      notify({ title: "Identifiant copié", tone: "success", durationMs: 2200 });
      // AUI-4243 : ne créer aucune minuterie ni mise à jour locale après démontage du bouton.
      if (!mountedRef.current) {
        return;
      }
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, 1800);
    } catch {
      notify({
        title: "Copie refusée",
        description: isInsecureContext
          ? "Le presse-papiers automatique requiert une connexion sécurisée (HTTPS ou localhost). Sélectionnez la valeur manuellement pour la copier."
          : "Le navigateur a refusé l’accès au presse-papiers. Sélectionnez la valeur manuellement pour la copier.",
        tone: "attention",
      });
    }
  };

  const visibleText = copied ? "Copié" : label;
  const accessibleLabel = (() => {
    if (!ariaLabel) {
      return visibleText;
    }
    const trimmedVisible = visibleText.trim();
    const trimmedAria = ariaLabel.trim();
    if (trimmedAria.toLowerCase().includes(trimmedVisible.toLowerCase())) {
      return trimmedAria;
    }
    const detail = trimmedAria.replace(/^copier\s+/i, "").trim();
    return detail.length > 0 ? `${trimmedVisible} — ${detail}` : trimmedVisible;
  })();

  return (
    <button
      type="button"
      className={compact ? "ui-copy-btn ui-copy-btn-compact" : "ui-copy-btn"}
      aria-label={accessibleLabel}
      onClick={() => {
        void handleCopy();
      }}
    >
      {copied ? (
        <Check size={13} strokeWidth={2} aria-hidden="true" />
      ) : (
        <Copy size={13} strokeWidth={1.85} aria-hidden="true" />
      )}
      <span>{visibleText}</span>
    </button>
  );
}
