// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Globe } from "lucide-react";
import { useI18n } from "../i18n";
import "./LanguageSelector.css";

export interface LanguageSelectorProps {
  readonly compact?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

export function LanguageSelector({
  compact = false,
  className,
  testId = "language-selector",
}: LanguageSelectorProps) {
  const { locale, localeMeta, locales, setLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleOutsidePointerDown = (event: PointerEvent): void => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setOpen(false);
      }
    };
    const handleOutsideFocus = (event: FocusEvent): void => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handleOutsidePointerDown);
    document.addEventListener("focusin", handleOutsideFocus);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handleOutsidePointerDown);
      document.removeEventListener("focusin", handleOutsideFocus);
    };
  }, [open]);

  const activeLabel = localeMeta.label;
  const triggerAriaLabel = t("lang.selectorAria", { language: localeMeta.nativeLabel });

  return (
    <div
      ref={rootRef}
      className={`ovpt-lang-selector${compact ? " ovpt-lang-selector--compact" : ""}${className ? ` ${className}` : ""}`}
      data-testid={testId}
      data-active-locale={locale}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ovpt-lang-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerAriaLabel}
        title={triggerAriaLabel}
        data-testid={`${testId}-trigger`}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <Globe size={14} strokeWidth={1.9} aria-hidden="true" />
        <span className="ovpt-lang-code" translate="no">
          {activeLabel}
        </span>
        <ChevronDown size={12} strokeWidth={2} className="ovpt-lang-chevron" aria-hidden="true" />
      </button>

      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={t("lang.menuLabel")}
          className="ovpt-lang-menu"
          data-testid={`${testId}-menu`}
        >
          {locales.map((entry) => {
            const isSelected = entry.code === locale;
            return (
              <button
                key={entry.code}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                className={`ovpt-lang-option${isSelected ? " is-active" : ""}`}
                data-testid={`${testId}-option-${entry.code}`}
                onClick={() => {
                  setLocale(entry.code);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <span className="ovpt-lang-option-native" lang={entry.htmlLang} translate="no">
                  {entry.nativeLabel}
                </span>
                <span className="ovpt-lang-option-code" translate="no">
                  {entry.label}
                </span>
                <span className="ovpt-lang-option-check" aria-hidden="true">
                  {isSelected ? <Check size={14} strokeWidth={2.2} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
