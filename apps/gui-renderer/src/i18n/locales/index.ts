// SPDX-License-Identifier: Apache-2.0
import enMessages from "./en.json";
import frMessages from "./fr.json";

export type LocaleMessages = Readonly<Record<string, string>>;

export type TextDirection = "ltr" | "rtl";

export interface LocaleDefinition {
  readonly code: string;
  readonly label: string;
  readonly nativeLabel: string;
  readonly htmlLang: string;
  readonly intlLocale: string;
  readonly dir: TextDirection;
  readonly messages: LocaleMessages;
}

export const SUPPORTED_LOCALES = [
  {
    code: "fr",
    label: "FR",
    nativeLabel: "Français",
    htmlLang: "fr",
    intlLocale: "fr-FR",
    dir: "ltr",
    messages: frMessages,
  },
  {
    code: "en",
    label: "EN",
    nativeLabel: "English",
    htmlLang: "en",
    intlLocale: "en-US",
    dir: "ltr",
    messages: enMessages,
  },
] as const satisfies readonly LocaleDefinition[];

export type SupportedLocaleCode = (typeof SUPPORTED_LOCALES)[number]["code"];

export const DEFAULT_LOCALE: SupportedLocaleCode = "fr";

export function normalizeLocaleCode(
  raw: string | null | undefined,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!trimmed) {
    return null;
  }
  const exact = locales.find(
    (entry) =>
      entry.code.toLowerCase() === trimmed ||
      entry.htmlLang.toLowerCase() === trimmed ||
      entry.intlLocale.toLowerCase() === trimmed,
  );
  if (exact) {
    return exact.code;
  }
  const primary = trimmed.split("-")[0];
  if (!primary) {
    return null;
  }
  const byPrimary = locales.find((entry) => entry.code.toLowerCase() === primary);
  return byPrimary ? byPrimary.code : null;
}

export function isSupportedLocale(
  value: unknown,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): value is string {
  return typeof value === "string" && normalizeLocaleCode(value, locales) !== null;
}

export function getLocaleDefinition(
  code: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): LocaleDefinition {
  const normalized = normalizeLocaleCode(code, locales);
  const matched = normalized ? locales.find((entry) => entry.code === normalized) : undefined;
  return matched ?? locales[0] ?? SUPPORTED_LOCALES[0];
}
