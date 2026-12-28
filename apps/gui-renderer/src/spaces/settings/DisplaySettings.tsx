// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_THEME_PREFERENCE,
  OVPT_THEME_STORAGE_KEY,
  THEME_PREFERENCE_KEY,
  readShortcutModePreference,
  readThemePreference,
  readUiScalePreference,
  resolveThemePreference,
  subscribeOvptThemeBridge,
  UI_PREFERENCES_CHANGED_EVENT,
  writeShortcutModePreference,
  writeThemePreference,
  writeUiScalePreference,
  type SpaceShortcutMode,
  type ThemePreference,
  type UiScalePercent,
} from "../../ipc/uiPreferences";

const UI_SCALE_STORAGE_KEY = "unleash.gui.uiScale";
const SHORTCUT_MODE_STORAGE_KEY = "unleash.gui.shortcutMode";

type PreferencesDetail = {
  readonly theme?: ThemePreference;
  readonly uiScale?: UiScalePercent;
  readonly shortcutMode?: SpaceShortcutMode;
};

function applyDocumentPreferences(next: PreferencesDetail): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  if (next.theme !== undefined) {
    root.dataset.theme = resolveThemePreference(next.theme);
    root.dataset.themePreference = next.theme;
  }
  if (next.uiScale !== undefined) {
    root.setAttribute("data-ui-scale", String(next.uiScale));
  }
  if (next.shortcutMode !== undefined) {
    root.setAttribute("data-shortcut-mode", next.shortcutMode);
  }
}

function didPersistInLocalStorage(key: string, expected: string): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    return window.localStorage.getItem(key) === expected;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type UnpersistedPreferences = {
  readonly theme: boolean;
  readonly uiScale: boolean;
  readonly shortcutMode: boolean;
};

const EMPTY_UNPERSISTED: UnpersistedPreferences = {
  theme: false,
  uiScale: false,
  shortcutMode: false,
};

function hasAnyUnpersisted(state: UnpersistedPreferences): boolean {
  return state.theme || state.uiScale || state.shortcutMode;
}

function describeUnpersisted(state: UnpersistedPreferences): string {
  const labels: string[] = [];
  if (state.theme) labels.push("thème");
  if (state.uiScale) labels.push("taille du texte");
  if (state.shortcutMode) labels.push("raccourcis clavier");
  return labels.join(", ");
}

export function DisplaySettings() {
  const [themePref, setThemePref] = useState<ThemePreference>(
    () => readThemePreference() ?? DEFAULT_THEME_PREFERENCE,
  );
  const [shortcutMode, setShortcutMode] = useState<SpaceShortcutMode>(() =>
    readShortcutModePreference(),
  );
  const [uiScale, setUiScale] = useState<UiScalePercent>(() => readUiScalePreference());
  const [unpersisted, setUnpersisted] = useState<UnpersistedPreferences>(EMPTY_UNPERSISTED);
  const storageUnavailable = hasAnyUnpersisted(unpersisted);
  // AUI-5219 : suivre l'échec de persistance par préférence afin que la synchronisation `storage`
  // des autres préférences reste active lorsqu'une seule clé échoue.
  const unpersistedRef = useRef<UnpersistedPreferences>(EMPTY_UNPERSISTED);
  const inMemoryRef = useRef<{
    theme: ThemePreference;
    shortcutMode: SpaceShortcutMode;
    uiScale: UiScalePercent;
  }>({
    theme: themePref,
    shortcutMode,
    uiScale,
  });

  useEffect(() => {
    unpersistedRef.current = unpersisted;
  }, [unpersisted]);

  const markPreferencePersistence = (
    key: keyof UnpersistedPreferences,
    persisted: boolean,
  ): void => {
    setUnpersisted((prev) => {
      const next: UnpersistedPreferences =
        key === "theme"
          ? { ...prev, theme: !persisted }
          : key === "uiScale"
            ? { ...prev, uiScale: !persisted }
            : { ...prev, shortcutMode: !persisted };
      unpersistedRef.current = next;
      return next;
    });
  };

  useEffect(() => {
    const syncPreferences = (event?: Event): void => {
      if (event instanceof CustomEvent && isRecord(event.detail)) {
        const detail = event.detail;
        const detailTheme = detail.theme;
        const detailScale = detail.uiScale ?? detail.scale;
        const detailShortcut = detail.shortcutMode ?? detail.mode;
        let applied = false;
        if (detailTheme === "light" || detailTheme === "dark" || detailTheme === "system") {
          inMemoryRef.current.theme = detailTheme;
          setThemePref(detailTheme);
          applied = true;
        }
        if (
          detailScale === 100 ||
          detailScale === 125 ||
          detailScale === 150 ||
          detailScale === 200
        ) {
          inMemoryRef.current.uiScale = detailScale;
          setUiScale(detailScale);
          applied = true;
        }
        if (
          detailShortcut === "single_key" ||
          detailShortcut === "alt_modifier" ||
          detailShortcut === "disabled"
        ) {
          inMemoryRef.current.shortcutMode = detailShortcut;
          setShortcutMode(detailShortcut);
          applied = true;
        }
        if (applied) {
          return;
        }
      }

      const storageKey = event instanceof StorageEvent ? event.key : null;
      const locked = unpersistedRef.current;

      const shouldSyncTheme =
        !locked.theme &&
        (storageKey === null ||
          storageKey === THEME_PREFERENCE_KEY ||
          storageKey === OVPT_THEME_STORAGE_KEY);
      const shouldSyncScale =
        !locked.uiScale && (storageKey === null || storageKey === UI_SCALE_STORAGE_KEY);
      const shouldSyncShortcut =
        !locked.shortcutMode && (storageKey === null || storageKey === SHORTCUT_MODE_STORAGE_KEY);

      const fromStorageEvent = event?.type === "storage";
      if (shouldSyncTheme) {
        const nextTheme = readThemePreference() ?? DEFAULT_THEME_PREFERENCE;
        inMemoryRef.current.theme = nextTheme;
        setThemePref(nextTheme);
        if (fromStorageEvent) {
          applyDocumentPreferences({ theme: nextTheme });
        }
      }
      if (shouldSyncScale) {
        const nextScale = readUiScalePreference();
        inMemoryRef.current.uiScale = nextScale;
        setUiScale(nextScale);
        if (fromStorageEvent) {
          applyDocumentPreferences({ uiScale: nextScale });
        }
      }
      if (shouldSyncShortcut) {
        const nextShortcut = readShortcutModePreference();
        inMemoryRef.current.shortcutMode = nextShortcut;
        setShortcutMode(nextShortcut);
        if (fromStorageEvent) {
          applyDocumentPreferences({ shortcutMode: nextShortcut });
        }
      }
    };
    const unsubscribeBridge = subscribeOvptThemeBridge((snapshot) => {
      if (unpersistedRef.current.theme) {
        return;
      }
      inMemoryRef.current.theme = snapshot.preference;
      setThemePref(snapshot.preference);
    });
    window.addEventListener(UI_PREFERENCES_CHANGED_EVENT, syncPreferences);
    window.addEventListener("storage", syncPreferences);
    return () => {
      unsubscribeBridge();
      window.removeEventListener(UI_PREFERENCES_CHANGED_EVENT, syncPreferences);
      window.removeEventListener("storage", syncPreferences);
    };
  }, []);

  const notifyFallbackEvent = (detail: PreferencesDetail): void => {
    try {
      window.dispatchEvent(new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail }));
    } catch {
      // Contexte restreint sans émission d’événement fenêtre.
    }
  };

  return (
    <section
      className="panel-card space-panel"
      aria-label="Accessibilité, taille du texte et raccourcis"
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">Affichage et raccourcis</h3>
          <p className="space-subtitle">
            Ces préférences s’appliquent immédiatement à cet appareil.
          </p>
        </div>
      </div>

      {storageUnavailable ? (
        <div
          className="space-warning-box space-mb-2"
          role="status"
          data-testid="display-storage-warning"
        >
          <span>
            Stockage local indisponible ({describeUnpersisted(unpersisted)}) : ces réglages
            d’affichage sont appliqués immédiatement en mémoire pour cette session, mais ne seront
            pas conservés après rechargement.
          </span>
        </div>
      ) : null}

      <div className="space-form-grid">
        <label className="space-field">
          <span>Thème de l&apos;interface</span>
          <select
            aria-label="Thème de l'interface"
            className="control-input"
            value={themePref}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === "light" || v === "dark" || v === "system") {
                inMemoryRef.current.theme = v;
                setThemePref(v);
                applyDocumentPreferences({ theme: v });
                writeThemePreference(v);
                const persisted = didPersistInLocalStorage(THEME_PREFERENCE_KEY, v);
                markPreferencePersistence("theme", persisted);
                if (!persisted) {
                  notifyFallbackEvent({ theme: v });
                }
              }
            }}
          >
            <option value="light">Clair (par défaut)</option>
            <option value="dark">Sombre</option>
            <option value="system">Système (automatique)</option>
          </select>
        </label>

        <label className="space-field">
          <span>Taille du texte de l&apos;interface</span>
          <select
            aria-label="Taille du texte de l'interface"
            className="control-input"
            value={String(uiScale)}
            onChange={(e) => {
              const parsed = Number(e.currentTarget.value);
              if (parsed === 100 || parsed === 125 || parsed === 150 || parsed === 200) {
                inMemoryRef.current.uiScale = parsed;
                setUiScale(parsed);
                applyDocumentPreferences({ uiScale: parsed });
                writeUiScalePreference(parsed);
                const persisted = didPersistInLocalStorage(UI_SCALE_STORAGE_KEY, String(parsed));
                markPreferencePersistence("uiScale", persisted);
                if (!persisted) {
                  notifyFallbackEvent({ uiScale: parsed });
                }
              }
            }}
          >
            <option value="100">100 % (taille par défaut)</option>
            <option value="125">125 %</option>
            <option value="150">150 %</option>
            <option value="200">200 %</option>
          </select>
        </label>

        <label className="space-field">
          <span>Raccourcis clavier des espaces</span>
          <select
            aria-label="Raccourcis clavier des espaces"
            className="control-input"
            value={shortcutMode}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === "single_key" || v === "alt_modifier" || v === "disabled") {
                inMemoryRef.current.shortcutMode = v;
                setShortcutMode(v);
                applyDocumentPreferences({ shortcutMode: v });
                writeShortcutModePreference(v);
                const persisted = didPersistInLocalStorage(SHORTCUT_MODE_STORAGE_KEY, v);
                markPreferencePersistence("shortcutMode", persisted);
                if (!persisted) {
                  notifyFallbackEvent({ shortcutMode: v });
                }
              }
            }}
          >
            <option value="single_key">Touches 1 à 0</option>
            <option value="alt_modifier">Alt + touches 1 à 0</option>
            <option value="disabled">Désactivés</option>
          </select>
        </label>
      </div>
    </section>
  );
}
