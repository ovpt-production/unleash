// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useToast } from "./ToastProvider";
import { t, useI18n } from "../../i18n";

export function CopyIdButton({
  value,
  label = t("ui.components.ui.CopyIdButton.copier_l_id_428bf5"),
  ariaLabel,
  compact = false,
  testId = "copy-id-btn",
}: {
  readonly value: string;
  readonly label?: string;
  readonly ariaLabel?: string;
  readonly compact?: boolean;
  readonly testId?: string;
}) {
  useI18n();
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const copyReqIdRef = useRef(0);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const { notify } = useToast();
  const copied = copiedValue !== null && copiedValue === value;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyReqIdRef.current += 1;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    copyReqIdRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopiedValue(null);
  }, [value]);

  const handleCopy = async (): Promise<void> => {
    const reqId = ++copyReqIdRef.current;
    const targetValue = value;
    const clipboard =
      typeof navigator !== "undefined"
        ? (navigator as { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard
        : undefined;
    const isInsecureContext = typeof window !== "undefined" && !window.isSecureContext;
    if (!clipboard?.writeText) {
      notify({
        title: t("ui.components.VersionBadge.copie_indisponible_88ea60"),
        description: isInsecureContext
          ? t("ui.components.ui.CopyIdButton.le_presse_papiers_automatiqu_fdb076")
          : t("ui.components.ui.CopyIdButton.le_presse_papiers_automatiqu_202162"),
        tone: "attention",
      });
      return;
    }
    try {
      await clipboard.writeText(targetValue);
      // AUI-4243 : ne créer aucune minuterie ni mise à jour locale après démontage ou changement de cible.
      if (
        !mountedRef.current ||
        copyReqIdRef.current !== reqId ||
        latestValueRef.current !== targetValue
      ) {
        return;
      }
      notify({
        title: t("ui.components.ui.CopyIdButton.identifiant_copie_7084c3"),
        tone: "success",
        durationMs: 2200,
      });
      setCopiedValue(targetValue);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current && copyReqIdRef.current === reqId) {
          setCopiedValue(null);
        }
      }, 1800);
    } catch {
      if (!mountedRef.current || copyReqIdRef.current !== reqId) {
        return;
      }
      notify({
        title: t("ui.components.ui.CopyIdButton.copie_refusee_c000d4"),
        description: isInsecureContext
          ? t("ui.components.ui.CopyIdButton.le_presse_papiers_automatiqu_fdb076")
          : t("ui.components.ui.CopyIdButton.le_navigateur_a_refuse_l_acc_177a96"),
        tone: "attention",
      });
    }
  };

  const visibleText = copied ? t("ui.components.VersionBadge.copie_b3ae01") : label;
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
      data-testid={testId}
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
