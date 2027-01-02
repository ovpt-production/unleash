// SPDX-License-Identifier: Apache-2.0

import type { ThemeMode } from "./types";

export type SpaceShortcutMode = "single_key" | "alt_modifier" | "disabled";
export type UiScalePercent = 100 | 125 | 150 | 200;
export type ThemePreference = ThemeMode | "system";

export type OvptThemeSnapshot = {
  readonly theme: ThemeMode;
  readonly preference: ThemePreference;
};

export type OvptThemeApi = {
  readonly COOKIE_NAME?: string;
  readonly STORAGE_KEY?: string;
  readonly MESSAGE_TYPE?: string;
  init?: () => OvptThemeSnapshot;
  getTheme?: () => ThemeMode;
  getPreference?: () => ThemePreference;
  setPreference?: (preference: ThemePreference) => OvptThemeSnapshot;
  toggle?: () => OvptThemeSnapshot;
  subscribe?: (callback: (snapshot: OvptThemeSnapshot) => void) => () => void;
  resolveCookieDomain?: (hostname: string) => string | null;
  isAllowedOrigin?: (origin: string) => boolean;
};

declare global {
  interface Window {
    OvptTheme?: OvptThemeApi;
  }
}

export {
  appendUiLocalesParam,
  OVPT_LOCALE_COOKIE,
  OVPT_LOCALE_STORAGE_KEY,
  readLocaleCookie,
  resolveParentCookieDomain,
  writeLocaleCookie,
} from "../i18n/ovptLocaleCookie";

const SHORTCUT_MODE_KEY = "unleash.gui.shortcutMode";
const UI_SCALE_KEY = "unleash.gui.uiScale";
export const DIAGNOSTIC_IPC_MODE_KEY = "unleash.gui.diagnosticIpcMode";
export const THEME_PREFERENCE_KEY = "unleash.gui.theme";
export const OVPT_THEME_STORAGE_KEY = "ovpt_theme";
export const OVPT_THEME_COOKIE_NAME = "ovpt_theme";
export const DEFAULT_THEME_PREFERENCE: ThemeMode = "light";
export const UI_PREFERENCES_CHANGED_EVENT = "unleash:preferences-changed";

const SHARED_COOKIE_SUFFIXES = [
  "qa.k8s.home.arpa",
  "dev.k8s.home.arpa",
  "demo.ovpt.ai",
  "ovpt.test",
] as const;

const ALLOWED_ORIGIN_HOST_RE =
  /^([a-z0-9-]+\.)*(qa\.k8s\.home\.arpa|dev\.k8s\.home\.arpa|demo\.ovpt\.ai|ovpt\.test)$/i;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAX_AGE_SECONDS = 31536000;

function isValidThemePreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

function resolveSharedCookieDomain(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.includes(":") || IPV4_RE.test(host)) {
    return null;
  }
  for (const suffix of SHARED_COOKIE_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return `.${suffix}`;
    }
  }
  return null;
}

export function isAllowedThemeOrigin(origin: string): boolean {
  if (!origin || origin === "null") {
    return false;
  }
  if (typeof window !== "undefined" && window.OvptTheme?.isAllowedOrigin) {
    try {
      if (window.OvptTheme.isAllowedOrigin(origin)) {
        return true;
      }
    } catch {
      // Fallback to local origin validation.
    }
  }
  if (typeof window !== "undefined" && origin === window.location.origin) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:") {
      return ALLOWED_ORIGIN_HOST_RE.test(host) || host === "localhost" || host === "127.0.0.1";
    }
    if (parsed.protocol === "http:") {
      return host === "localhost" || host === "127.0.0.1";
    }
    return false;
  } catch {
    return false;
  }
}

function readOvptThemeCookie(): ThemePreference | null {
  if (typeof document === "undefined") {
    return null;
  }
  try {
    const raw = document.cookie;
    if (typeof raw !== "string") {
      return null;
    }
    const match = /(?:^|;\s*)ovpt_theme=(light|dark|system)(?:;|$)/.exec(raw);
    const value = match?.[1];
    return isValidThemePreference(value) ? value : null;
  } catch {
    return null;
  }
}

function writeOvptThemeCookie(theme: ThemePreference): void {
  if (typeof document === "undefined") {
    return;
  }
  try {
    const parts = [
      `${OVPT_THEME_COOKIE_NAME}=${encodeURIComponent(theme)}`,
      "Path=/",
      "SameSite=Lax",
      `Max-Age=${String(MAX_AGE_SECONDS)}`,
    ];
    if (typeof window !== "undefined") {
      const domain = resolveSharedCookieDomain(window.location.hostname);
      if (domain) {
        parts.push(`Domain=${domain}`);
      }
      if (window.location.protocol === "https:") {
        parts.push("Secure");
      }
    }
    document.cookie = parts.join("; ");
  } catch {
    // Ignore cookie write errors in restricted contexts.
  }
}

function readStorageThemeKey(key: string): ThemePreference | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(key);
    return isValidThemePreference(raw) ? raw : null;
  } catch {
    return null;
  }
}

function applyThemeToDocument(preference: ThemePreference): ThemeMode {
  const resolved = resolveThemePreference(preference);
  if (typeof document !== "undefined") {
    const rootEl = document.documentElement;
    if (rootEl.dataset.theme !== resolved) {
      rootEl.dataset.theme = resolved;
    }
    if (rootEl.dataset.themePreference !== preference) {
      rootEl.dataset.themePreference = preference;
    }
  }
  return resolved;
}

export function readSystemDarkPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

export function readThemePreference(): ThemePreference | null {
  if (typeof window === "undefined") {
    return DEFAULT_THEME_PREFERENCE;
  }

  const fromLegacyStorage = readStorageThemeKey(THEME_PREFERENCE_KEY);
  const fromOvptStorage = readStorageThemeKey(OVPT_THEME_STORAGE_KEY);
  const fromCookie = readOvptThemeCookie();

  if (window.OvptTheme?.getPreference) {
    try {
      const fromGlobal = window.OvptTheme.getPreference();
      if (isValidThemePreference(fromGlobal)) {
        // Honour explicit cross-subdomain cookie/OvptTheme state when present.
        if (fromCookie !== null) {
          return fromCookie;
        }
        if (fromOvptStorage !== null) {
          return fromOvptStorage;
        }
        if (fromLegacyStorage !== null) {
          return fromLegacyStorage;
        }
        return fromGlobal;
      }
    } catch {
      // Fall through to cookie / localStorage lookup.
    }
  }

  if (fromCookie !== null) {
    return fromCookie;
  }
  if (fromOvptStorage !== null) {
    return fromOvptStorage;
  }
  if (fromLegacyStorage !== null) {
    return fromLegacyStorage;
  }
  return DEFAULT_THEME_PREFERENCE;
}

export function writeThemePreference(theme: ThemePreference): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(THEME_PREFERENCE_KEY, theme);
    window.localStorage.setItem(OVPT_THEME_STORAGE_KEY, theme);
  } catch {
    // Stockage local indisponible
  }

  if (window.OvptTheme?.setPreference) {
    try {
      window.OvptTheme.setPreference(theme);
    } catch {
      writeOvptThemeCookie(theme);
      applyThemeToDocument(theme);
    }
  } else {
    writeOvptThemeCookie(theme);
    applyThemeToDocument(theme);
  }

  try {
    window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT));
  } catch {
    // Ignore event dispatch issues in restricted contexts.
  }
}

export function resolveThemePreference(
  preference: ThemePreference | null,
  systemDark = readSystemDarkPreference(),
): ThemeMode {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  if (preference === "system") {
    return systemDark ? "dark" : "light";
  }
  return DEFAULT_THEME_PREFERENCE;
}

export function subscribeOvptThemeBridge(
  onChange?: (snapshot: OvptThemeSnapshot) => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const notify = (preference: ThemePreference): void => {
    const resolved = applyThemeToDocument(preference);
    onChange?.({ theme: resolved, preference });
  };

  let unsubscribeGlobal: (() => void) | null = null;
  if (window.OvptTheme?.subscribe) {
    try {
      unsubscribeGlobal = window.OvptTheme.subscribe((snapshot) => {
        if (!isValidThemePreference(snapshot.preference)) {
          return;
        }
        try {
          window.localStorage.setItem(THEME_PREFERENCE_KEY, snapshot.preference);
          window.localStorage.setItem(OVPT_THEME_STORAGE_KEY, snapshot.preference);
        } catch {
          // Ignore storage write issues.
        }
        window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT));
        notify(snapshot.preference);
      });
    } catch {
      unsubscribeGlobal = null;
    }
  }

  const handleMessage = (event: MessageEvent): void => {
    if (!isAllowedThemeOrigin(event.origin)) {
      return;
    }
    const raw: unknown = event.data;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return;
    }
    const payload = raw as Record<string, unknown>;
    const msgType = payload.type;
    if (msgType !== "ovpt:theme" && msgType !== "ovpt:theme-change") {
      return;
    }
    const nextPref = isValidThemePreference(payload.preference)
      ? payload.preference
      : isValidThemePreference(payload.theme)
        ? payload.theme
        : null;
    if (nextPref === null) {
      return;
    }
    try {
      window.localStorage.setItem(THEME_PREFERENCE_KEY, nextPref);
      window.localStorage.setItem(OVPT_THEME_STORAGE_KEY, nextPref);
    } catch {
      // Ignore storage write issues.
    }
    writeOvptThemeCookie(nextPref);
    notify(nextPref);
    window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT));
  };

  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== OVPT_THEME_STORAGE_KEY && event.key !== THEME_PREFERENCE_KEY) {
      return;
    }
    const nextPref = isValidThemePreference(event.newValue)
      ? event.newValue
      : DEFAULT_THEME_PREFERENCE;
    try {
      window.localStorage.setItem(THEME_PREFERENCE_KEY, nextPref);
      window.localStorage.setItem(OVPT_THEME_STORAGE_KEY, nextPref);
    } catch {
      // Ignore storage write issues.
    }
    writeOvptThemeCookie(nextPref);
    notify(nextPref);
    window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT));
  };

  window.addEventListener("message", handleMessage);
  window.addEventListener("storage", handleStorage);

  return () => {
    window.removeEventListener("message", handleMessage);
    window.removeEventListener("storage", handleStorage);
    unsubscribeGlobal?.();
  };
}

let memoryShortcutMode: SpaceShortcutMode | null = null;
let shortcutModeMemoryOnly = false;
let memoryUiScale: UiScalePercent | null = null;
let uiScaleMemoryOnly = false;

export function readShortcutModePreference(): SpaceShortcutMode {
  if (shortcutModeMemoryOnly && memoryShortcutMode !== null) {
    return memoryShortcutMode;
  }
  if (typeof window === "undefined") {
    return memoryShortcutMode ?? "single_key";
  }
  try {
    const raw = window.localStorage.getItem(SHORTCUT_MODE_KEY);
    if (raw === "alt_modifier" || raw === "disabled" || raw === "single_key") {
      memoryShortcutMode = raw;
      shortcutModeMemoryOnly = false;
      return raw;
    }
    memoryShortcutMode = null;
    return "single_key";
  } catch {
    return memoryShortcutMode ?? "single_key";
  }
}

export function writeShortcutModePreference(mode: SpaceShortcutMode): void {
  memoryShortcutMode = mode;
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(SHORTCUT_MODE_KEY, mode);
    shortcutModeMemoryOnly = false;
  } catch {
    // Stockage local indisponible : repli mémoire de session (AUI-0958).
    shortcutModeMemoryOnly = true;
  }
  window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail: { mode } }));
}

export function readUiScalePreference(): UiScalePercent {
  if (uiScaleMemoryOnly && memoryUiScale !== null) {
    return memoryUiScale;
  }
  if (typeof window === "undefined") {
    return memoryUiScale ?? 100;
  }
  try {
    const raw = window.localStorage.getItem(UI_SCALE_KEY);
    if (raw === "125") {
      memoryUiScale = 125;
      uiScaleMemoryOnly = false;
      return 125;
    }
    if (raw === "150") {
      memoryUiScale = 150;
      uiScaleMemoryOnly = false;
      return 150;
    }
    if (raw === "200") {
      memoryUiScale = 200;
      uiScaleMemoryOnly = false;
      return 200;
    }
    memoryUiScale = null;
    return 100;
  } catch {
    return memoryUiScale ?? 100;
  }
}

export function writeUiScalePreference(scale: UiScalePercent): void {
  memoryUiScale = scale;
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(UI_SCALE_KEY, String(scale));
    uiScaleMemoryOnly = false;
  } catch {
    // Stockage local indisponible : repli mémoire de session (AUI-0958).
    uiScaleMemoryOnly = true;
  }
  window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail: { scale } }));
}

export function readDiagnosticIpcModePreference(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    return window.localStorage.getItem(DIAGNOSTIC_IPC_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeDiagnosticIpcModePreference(enabled: boolean): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (enabled) {
      window.localStorage.setItem(DIAGNOSTIC_IPC_MODE_KEY, "1");
    } else {
      window.localStorage.removeItem(DIAGNOSTIC_IPC_MODE_KEY);
    }
  } catch {
    // Ignore restricted storage contexts.
  }
  window.dispatchEvent(
    new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail: { diagnosticIpcMode: enabled } }),
  );
}
