// SPDX-License-Identifier: Apache-2.0
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { I18nProvider as ReactAriaI18nProvider } from "react-aria-components";
import { isAllowedThemeOrigin, UI_PREFERENCES_CHANGED_EVENT } from "../ipc/uiPreferences";
import {
  DEFAULT_LOCALE,
  getLocaleDefinition,
  normalizeLocaleCode,
  SUPPORTED_LOCALES,
  type LocaleDefinition,
} from "./locales";
import { OVPT_LOCALE_STORAGE_KEY, readLocaleCookie, writeLocaleCookie } from "./ovptLocaleCookie";

export {
  DEFAULT_LOCALE,
  getLocaleDefinition,
  normalizeLocaleCode,
  SUPPORTED_LOCALES,
  type LocaleDefinition,
  type LocaleMessages,
  type SupportedLocaleCode,
  type TextDirection,
} from "./locales";
export {
  appendUiLocalesParam,
  OVPT_LOCALE_COOKIE,
  OVPT_LOCALE_STORAGE_KEY,
  readLocaleCookie,
  resolveParentCookieDomain,
  writeLocaleCookie,
} from "./ovptLocaleCookie";

export type TranslationParams = Readonly<Record<string, string | number | boolean>>;

const LEGACY_LOCALE_STORAGE_KEYS = ["ovpt_lang", "ovpt-language", "hector.ui.lang"] as const;

let activeLocaleStore: string = DEFAULT_LOCALE;
let memoryLocalePreference: string | null = null;
let explicitLocaleSelected = false;
const localeListeners = new Set<() => void>();

function notifyLocaleListeners(): void {
  for (const listener of localeListeners) {
    listener();
  }
}

function readQueryLangParam(
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const fromSearch = normalizeLocaleCode(searchParams.get("lang"), locales);
    if (fromSearch) {
      return fromSearch;
    }
    const hash = window.location.hash;
    const qIndex = hash.indexOf("?");
    if (qIndex >= 0) {
      const hashParams = new URLSearchParams(hash.slice(qIndex + 1));
      const fromHash = normalizeLocaleCode(hashParams.get("lang"), locales);
      if (fromHash) {
        return fromHash;
      }
    }
  } catch {
    // Ignore URL parsing errors in restricted runtimes.
  }
  return null;
}

function readStorageKey(
  key: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return normalizeLocaleCode(window.localStorage.getItem(key), locales);
  } catch {
    return null;
  }
}

export function detectStoredLocalePreference(
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string | null {
  const fromQuery = readQueryLangParam(locales);
  if (fromQuery) {
    return fromQuery;
  }
  const fromPrimaryStorage = readStorageKey(OVPT_LOCALE_STORAGE_KEY, locales);
  if (fromPrimaryStorage) {
    return fromPrimaryStorage;
  }
  const fromCookie = normalizeLocaleCode(readLocaleCookie(), locales);
  if (fromCookie) {
    return fromCookie;
  }
  for (const legacyKey of LEGACY_LOCALE_STORAGE_KEYS) {
    const fromLegacy = readStorageKey(legacyKey, locales);
    if (fromLegacy) {
      return fromLegacy;
    }
  }
  return normalizeLocaleCode(memoryLocalePreference, locales);
}

export function resolveInitialLocale(
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const detected = detectStoredLocalePreference(locales);
  if (detected) {
    explicitLocaleSelected = true;
    return detected;
  }
  return locales[0]?.code ?? DEFAULT_LOCALE;
}

export function hasExplicitLocalePreference(
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): boolean {
  return explicitLocaleSelected || detectStoredLocalePreference(locales) !== null;
}

export function applyLocaleToDocument(
  code: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): LocaleDefinition {
  const meta = getLocaleDefinition(code, locales);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.lang !== meta.htmlLang) {
      root.lang = meta.htmlLang;
    }
    if (root.dir !== meta.dir) {
      root.dir = meta.dir;
    }
  }
  return meta;
}

function syncUrlLangParamIfPresent(code: string): void {
  if (typeof window === "undefined" || typeof window.history.replaceState !== "function") {
    return;
  }
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("lang")) {
      return;
    }
    if (url.searchParams.get("lang") === code) {
      return;
    }
    url.searchParams.set("lang", code);
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  } catch {
    // Ignore history API restrictions in sandboxed/Tauri contexts.
  }
}

export function persistLocalePreference(
  code: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const meta = getLocaleDefinition(code, locales);
  memoryLocalePreference = meta.code;
  explicitLocaleSelected = true;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(OVPT_LOCALE_STORAGE_KEY, meta.code);
    } catch {
      // Fallback to in-memory preference when localStorage is unavailable (Tauri/private mode).
    }
    writeLocaleCookie(meta.code);
    syncUrlLangParamIfPresent(meta.code);
    try {
      window.dispatchEvent(
        new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail: { locale: meta.code } }),
      );
    } catch {
      // Ignore event dispatch restrictions.
    }
  }
  applyLocaleToDocument(meta.code, locales);
  return meta.code;
}

export function getActiveLocale(): string {
  return activeLocaleStore;
}

export function getActiveLocaleDefinition(
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): LocaleDefinition {
  return getLocaleDefinition(activeLocaleStore, locales);
}

export function setActiveLocale(
  code: string,
  options?: { readonly persist?: boolean; readonly locales?: readonly LocaleDefinition[] },
): string {
  const locales = options?.locales ?? SUPPORTED_LOCALES;
  const meta = getLocaleDefinition(code, locales);
  const persist = options?.persist ?? true;
  if (persist) {
    persistLocalePreference(meta.code, locales);
  } else {
    applyLocaleToDocument(meta.code, locales);
  }
  if (activeLocaleStore !== meta.code) {
    activeLocaleStore = meta.code;
    notifyLocaleListeners();
  }
  return meta.code;
}

export function subscribeLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function resetLocaleForTests(): void {
  activeLocaleStore = DEFAULT_LOCALE;
  memoryLocalePreference = null;
  explicitLocaleSelected = false;
  applyLocaleToDocument(DEFAULT_LOCALE);
  notifyLocaleListeners();
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, name: string) => {
    if (Object.hasOwn(params, name)) {
      const value = params[name];
      return value !== undefined ? String(value) : match;
    }
    return match;
  });
}

/**
 * Pure translation resolver with canonical fallback chain:
 * activeLocale -> en -> fr -> key
 */
export function translate(
  key: string,
  params?: TranslationParams,
  localeOverride?: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const code = localeOverride ?? activeLocaleStore;
  const active = getLocaleDefinition(code, locales);
  const activeVal = active.messages[key];
  if (typeof activeVal === "string" && activeVal.length > 0) {
    return interpolate(activeVal, params);
  }
  const enDef = locales.find((entry) => entry.code === "en");
  const enVal = enDef?.messages[key];
  if (typeof enVal === "string" && enVal.length > 0) {
    return interpolate(enVal, params);
  }
  const frDef = locales.find((entry) => entry.code === "fr");
  const frVal = frDef?.messages[key];
  if (typeof frVal === "string" && frVal.length > 0) {
    return interpolate(frVal, params);
  }
  return key;
}

export function t(key: string, params?: TranslationParams): string {
  return translate(key, params, activeLocaleStore);
}

/**
 * Reactive ReadonlyMap backed by i18n translation keys.
 * Every `.get()` and iteration evaluates dynamically against the active locale.
 */
export function createLocalizedMap<K>(
  entries: ReadonlyArray<readonly [K, string]>,
): ReadonlyMap<K, string> {
  const keyMap = new Map<K, string>(entries);
  return {
    get size(): number {
      return keyMap.size;
    },
    has(key: K): boolean {
      return keyMap.has(key);
    },
    get(key: K): string | undefined {
      const i18nKey = keyMap.get(key);
      return i18nKey !== undefined ? t(i18nKey) : undefined;
    },
    keys(): MapIterator<K> {
      return keyMap.keys();
    },
    *values(): MapIterator<string> {
      for (const i18nKey of keyMap.values()) {
        yield t(i18nKey);
      }
    },
    *entries(): MapIterator<[K, string]> {
      for (const [k, i18nKey] of keyMap.entries()) {
        yield [k, t(i18nKey)];
      }
    },
    forEach(
      callbackfn: (value: string, key: K, map: ReadonlyMap<K, string>) => void,
      thisArg?: unknown,
    ): void {
      for (const [k, i18nKey] of keyMap.entries()) {
        callbackfn.call(thisArg, t(i18nKey), k, this);
      }
    },
    [Symbol.iterator](): MapIterator<[K, string]> {
      return this.entries();
    },
  };
}

export function formatDate(
  value: string | number | Date,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === "string" ? value : "";
  }
  const meta = getLocaleDefinition(localeOverride ?? activeLocaleStore, locales);
  return new Intl.DateTimeFormat(meta.intlLocale, options).format(date);
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  localeOverride?: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const meta = getLocaleDefinition(localeOverride ?? activeLocaleStore, locales);
  return new Intl.NumberFormat(meta.intlLocale, options).format(value);
}

export function formatCurrency(
  value: number,
  currency = "USD",
  options?: Intl.NumberFormatOptions,
  localeOverride?: string,
  locales: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const meta = getLocaleDefinition(localeOverride ?? activeLocaleStore, locales);
  return new Intl.NumberFormat(meta.intlLocale, {
    style: "currency",
    currency,
    ...options,
  }).format(value);
}

export interface I18nContextValue {
  readonly locale: string;
  readonly localeMeta: LocaleDefinition;
  readonly locales: readonly LocaleDefinition[];
  readonly setLocale: (code: string) => void;
  readonly t: (key: string, params?: TranslationParams) => string;
  readonly formatDate: (
    value: string | number | Date,
    options?: Intl.DateTimeFormatOptions,
  ) => string;
  readonly formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  readonly formatCurrency: (
    value: number,
    currency?: string,
    options?: Intl.NumberFormatOptions,
  ) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export interface I18nProviderProps {
  readonly children: ReactNode;
  readonly initialLocale?: string;
  readonly locales?: readonly LocaleDefinition[];
}

export function I18nProvider({
  children,
  initialLocale,
  locales = SUPPORTED_LOCALES,
}: I18nProviderProps) {
  const [locale, setLocaleState] = useState<string>(() => {
    const resolved = initialLocale
      ? getLocaleDefinition(initialLocale, locales).code
      : resolveInitialLocale(locales);
    activeLocaleStore = resolved;
    applyLocaleToDocument(resolved, locales);
    return resolved;
  });

  const setLocale = useCallback(
    (nextCode: string) => {
      const resolved = setActiveLocale(nextCode, { persist: true, locales });
      setLocaleState(resolved);
    },
    [locales],
  );

  // Sync external store updates (e.g. programmatic setActiveLocale) into React state
  useEffect(() => {
    return subscribeLocale(() => {
      const current = getLocaleDefinition(activeLocaleStore, locales).code;
      setLocaleState((prev) => (prev === current ? prev : current));
    });
  }, [locales]);

  // Keep document lang/dir synchronized on locale changes
  useEffect(() => {
    applyLocaleToDocument(locale, locales);
  }, [locale, locales]);

  // Cross-tab localStorage & cross-subdomain postMessage bridge (mirrors uiPreferences.ts)
  useEffect(() => {
    if (typeof window === "undefined") {
      return undefined;
    }
    const handleStorage = (event: StorageEvent): void => {
      if (
        event.key !== OVPT_LOCALE_STORAGE_KEY &&
        !LEGACY_LOCALE_STORAGE_KEYS.includes(
          event.key as (typeof LEGACY_LOCALE_STORAGE_KEYS)[number],
        )
      ) {
        return;
      }
      const next = normalizeLocaleCode(event.newValue, locales);
      if (next) {
        const applied = setActiveLocale(next, { persist: false, locales });
        writeLocaleCookie(applied);
        setLocaleState(applied);
      }
    };

    const handleMessage = (event: MessageEvent): void => {
      if (!isAllowedThemeOrigin(event.origin)) {
        return;
      }
      const raw: unknown = event.data;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return;
      }
      const payload = raw as Record<string, unknown>;
      if (payload.type !== "ovpt:locale" && payload.type !== "ovpt:locale-change") {
        return;
      }
      const candidate =
        typeof payload.locale === "string"
          ? payload.locale
          : typeof payload.lang === "string"
            ? payload.lang
            : null;
      const next = normalizeLocaleCode(candidate, locales);
      if (next) {
        setLocale(next);
      }
    };

    const handleVisibility = (): void => {
      if (document.visibilityState !== "visible") {
        return;
      }
      const fromCookie = normalizeLocaleCode(readLocaleCookie(), locales);
      if (fromCookie && fromCookie !== activeLocaleStore) {
        const applied = setActiveLocale(fromCookie, { persist: false, locales });
        setLocaleState(applied);
      }
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("message", handleMessage);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("message", handleMessage);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [locales, setLocale]);

  const localeMeta = useMemo(() => getLocaleDefinition(locale, locales), [locale, locales]);

  const translateBound = useCallback(
    (key: string, params?: TranslationParams) => translate(key, params, locale, locales),
    [locale, locales],
  );

  const formatDateBound = useCallback(
    (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
      formatDate(value, options, locale, locales),
    [locale, locales],
  );

  const formatNumberBound = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      formatNumber(value, options, locale, locales),
    [locale, locales],
  );

  const formatCurrencyBound = useCallback(
    (value: number, currency = "USD", options?: Intl.NumberFormatOptions) =>
      formatCurrency(value, currency, options, locale, locales),
    [locale, locales],
  );

  const contextValue = useMemo<I18nContextValue>(
    () => ({
      locale,
      localeMeta,
      locales,
      setLocale,
      t: translateBound,
      formatDate: formatDateBound,
      formatNumber: formatNumberBound,
      formatCurrency: formatCurrencyBound,
    }),
    [
      formatCurrencyBound,
      formatDateBound,
      formatNumberBound,
      locale,
      localeMeta,
      locales,
      setLocale,
      translateBound,
    ],
  );

  return (
    <I18nContext.Provider value={contextValue}>
      <ReactAriaI18nProvider locale={localeMeta.intlLocale}>{children}</ReactAriaI18nProvider>
    </I18nContext.Provider>
  );
}

/**
 * React hook subscribed to active locale.
 * Works both inside <I18nProvider> and in standalone component tests (falls back to reactive external store).
 */
export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  const storeLocale = useSyncExternalStore(subscribeLocale, getActiveLocale, getActiveLocale);

  const fallbackMeta = useMemo(() => getLocaleDefinition(storeLocale), [storeLocale]);
  const fallbackSetLocale = useCallback((nextCode: string) => {
    setActiveLocale(nextCode, { persist: true });
  }, []);
  const fallbackT = useCallback(
    (key: string, params?: TranslationParams) => translate(key, params, storeLocale),
    [storeLocale],
  );
  const fallbackFormatDate = useCallback(
    (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
      formatDate(value, options, storeLocale),
    [storeLocale],
  );
  const fallbackFormatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      formatNumber(value, options, storeLocale),
    [storeLocale],
  );
  const fallbackFormatCurrency = useCallback(
    (value: number, currency = "USD", options?: Intl.NumberFormatOptions) =>
      formatCurrency(value, currency, options, storeLocale),
    [storeLocale],
  );

  return useMemo<I18nContextValue>(() => {
    if (ctx !== null) {
      return ctx;
    }
    return {
      locale: storeLocale,
      localeMeta: fallbackMeta,
      locales: SUPPORTED_LOCALES,
      setLocale: fallbackSetLocale,
      t: fallbackT,
      formatDate: fallbackFormatDate,
      formatNumber: fallbackFormatNumber,
      formatCurrency: fallbackFormatCurrency,
    };
  }, [
    ctx,
    fallbackFormatCurrency,
    fallbackFormatDate,
    fallbackFormatNumber,
    fallbackMeta,
    fallbackSetLocale,
    fallbackT,
    storeLocale,
  ]);
}
