// SPDX-License-Identifier: Apache-2.0
/**
 * Reactive, locale-aware cached Intl.* formatters for OVPT · Unleash.
 * Replaces top-level hardcoded `new Intl.*("fr-FR")` singletons so dynamic FR <-> EN switching
 * updates dates, relative times, numbers, and USD amounts immediately.
 */

import { getActiveLocaleDefinition } from "./index";

const dateTimeCache = new Map<string, Intl.DateTimeFormat>();
const numberCache = new Map<string, Intl.NumberFormat>();
const relativeCache = new Map<string, Intl.RelativeTimeFormat>();

export function getActiveIntlLocale(): string {
  return getActiveLocaleDefinition().intlLocale;
}

export function getDateTimeFormatter(
  cacheKey: string,
  options: Intl.DateTimeFormatOptions,
  localeOverride?: string,
): Intl.DateTimeFormat {
  const intlLocale = localeOverride ?? getActiveIntlLocale();
  const fullKey = `${intlLocale}::${cacheKey}`;
  let formatter = dateTimeCache.get(fullKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlLocale, options);
    dateTimeCache.set(fullKey, formatter);
  }
  return formatter;
}

export function getNumberFormatter(
  cacheKey: string,
  options: Intl.NumberFormatOptions,
  localeOverride?: string,
): Intl.NumberFormat {
  const intlLocale = localeOverride ?? getActiveIntlLocale();
  const fullKey = `${intlLocale}::${cacheKey}`;
  let formatter = numberCache.get(fullKey);
  if (!formatter) {
    formatter = new Intl.NumberFormat(intlLocale, options);
    numberCache.set(fullKey, formatter);
  }
  return formatter;
}

export function getRelativeTimeFormatter(
  cacheKey = "auto",
  options: Intl.RelativeTimeFormatOptions = { numeric: "auto" },
  localeOverride?: string,
): Intl.RelativeTimeFormat {
  const intlLocale = localeOverride ?? getActiveIntlLocale();
  const fullKey = `${intlLocale}::${cacheKey}`;
  let formatter = relativeCache.get(fullKey);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(intlLocale, options);
    relativeCache.set(fullKey, formatter);
  }
  return formatter;
}

export function formatLocalizedDateTime(
  value: Date | number,
  cacheKey: string,
  options: Intl.DateTimeFormatOptions,
  localeOverride?: string,
): string {
  return getDateTimeFormatter(cacheKey, options, localeOverride).format(value);
}

export function formatLocalizedLocaleString(
  date: Date,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: string,
): string {
  return date.toLocaleString(localeOverride ?? getActiveIntlLocale(), options);
}

export function formatLocalizedTimeString(
  date: Date,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: string,
): string {
  return date.toLocaleTimeString(localeOverride ?? getActiveIntlLocale(), options);
}

export function formatLocalizedNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  localeOverride?: string,
): string {
  return value.toLocaleString(localeOverride ?? getActiveIntlLocale(), options);
}
