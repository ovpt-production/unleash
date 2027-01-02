// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_THEME_PREFERENCE,
  DIAGNOSTIC_IPC_MODE_KEY,
  OVPT_THEME_STORAGE_KEY,
  THEME_PREFERENCE_KEY,
  readDiagnosticIpcModePreference,
  readShortcutModePreference,
  readThemePreference,
  readUiScalePreference,
  resolveThemePreference,
  subscribeOvptThemeBridge,
  UI_PREFERENCES_CHANGED_EVENT,
  writeDiagnosticIpcModePreference,
  writeShortcutModePreference,
  writeThemePreference,
  writeUiScalePreference,
  type SpaceShortcutMode,
  type ThemePreference,
  type UiScalePercent,
} from "../../ipc/uiPreferences";
import { t, useI18n } from "../../i18n";
import { UiSelect } from "../../components/ui/UiSelect";

const UI_SCALE_STORAGE_KEY = "unleash.gui.uiScale";
const SHORTCUT_MODE_STORAGE_KEY = "unleash.gui.shortcutMode";

type PreferencesDetail = {
  readonly theme?: ThemePreference;
  readonly uiScale?: UiScalePercent;
  readonly shortcutMode?: SpaceShortcutMode;
  readonly diagnosticIpcMode?: boolean;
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
  readonly diagnosticIpcMode: boolean;
};

const EMPTY_UNPERSISTED: UnpersistedPreferences = {
  theme: false,
  uiScale: false,
  shortcutMode: false,
  diagnosticIpcMode: false,
};

function hasAnyUnpersisted(state: UnpersistedPreferences): boolean {
  return state.theme || state.uiScale || state.shortcutMode || state.diagnosticIpcMode;
}

function describeUnpersisted(state: UnpersistedPreferences): string {
  const labels: string[] = [];
  if (state.theme) labels.push(t("ui.spaces.settings.DisplaySettings.theme_11b3eb"));
  if (state.uiScale) {
    labels.push(t("ui.spaces.settings.DisplaySettings.taille_du_texte_de_l_interfa_4dd073"));
  }
  if (state.shortcutMode) {
    labels.push(t("ui.spaces.settings.DisplaySettings.raccourcis_clavier_des_espac_819aab"));
  }
  if (state.diagnosticIpcMode) {
    labels.push(t("m321.display.diagnosticModeTitle"));
  }
  return labels.join(", ");
}

export function DisplaySettings() {
  useI18n();
  const [themePref, setThemePref] = useState<ThemePreference>(
    () => readThemePreference() ?? DEFAULT_THEME_PREFERENCE,
  );
  const [shortcutMode, setShortcutMode] = useState<SpaceShortcutMode>(() =>
    readShortcutModePreference(),
  );
  const [uiScale, setUiScale] = useState<UiScalePercent>(() => readUiScalePreference());
  const [diagnosticIpcMode, setDiagnosticIpcMode] = useState<boolean>(() =>
    readDiagnosticIpcModePreference(),
  );
  const [unpersisted, setUnpersisted] = useState<UnpersistedPreferences>(EMPTY_UNPERSISTED);
  const storageUnavailable = hasAnyUnpersisted(unpersisted);
  // AUI-5219 : suivre l'échec de persistance par préférence afin que la synchronisation `storage`
  // des autres préférences reste active lorsqu'une seule clé échoue.
  const unpersistedRef = useRef<UnpersistedPreferences>(EMPTY_UNPERSISTED);
  const inMemoryRef = useRef<{
    theme: ThemePreference;
    shortcutMode: SpaceShortcutMode;
    uiScale: UiScalePercent;
    diagnosticIpcMode: boolean;
  }>({
    theme: themePref,
    shortcutMode,
    uiScale,
    diagnosticIpcMode,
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
            : key === "shortcutMode"
              ? { ...prev, shortcutMode: !persisted }
              : { ...prev, diagnosticIpcMode: !persisted };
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
        const detailDiagnostic = detail.diagnosticIpcMode;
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
        if (typeof detailDiagnostic === "boolean") {
          const actualDiagnostic = readDiagnosticIpcModePreference();
          inMemoryRef.current.diagnosticIpcMode = actualDiagnostic;
          setDiagnosticIpcMode(actualDiagnostic);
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
      const shouldSyncDiagnostic =
        !locked.diagnosticIpcMode &&
        (storageKey === null || storageKey === DIAGNOSTIC_IPC_MODE_KEY);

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
      if (shouldSyncDiagnostic) {
        const nextDiagnostic = readDiagnosticIpcModePreference();
        inMemoryRef.current.diagnosticIpcMode = nextDiagnostic;
        setDiagnosticIpcMode(nextDiagnostic);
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
      aria-label={t("ui.spaces.settings.DisplaySettings.accessibilite_taille_du_text_f6b822")}
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">
            {t("ui.spaces.settings.DisplaySettings.affichage_et_raccourcis_9030e5")}
          </h3>
          <p className="space-subtitle">
            {t("ui.spaces.settings.DisplaySettings.ces_preferences_s_appliquent_d162c6")}{" "}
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
            {t("ui.spaces.settings.DisplaySettings.stockage_local_indisponible_e28d02")}
            {describeUnpersisted(unpersisted)}
            {t("ui.spaces.settings.DisplaySettings.ces_reglages_d_affichage_son_f4b520")}{" "}
          </span>
        </div>
      ) : null}

      <div className="space-form-grid">
        <label className="space-field">
          <span>{t("ui.spaces.settings.DisplaySettings.theme_de_l_interface_4c88fb")}</span>
          <UiSelect
            aria-label={t("ui.spaces.settings.DisplaySettings.theme_de_l_interface_4c88fb")}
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
            data-testid="display-settings-select-theme-de-l-interface"
          >
            <option value="light">
              {t("ui.spaces.settings.DisplaySettings.clair_par_defaut_cd28e2")}
            </option>
            <option value="dark">{t("ui.spaces.settings.DisplaySettings.sombre_b1fa84")}</option>
            <option value="system">
              {t("ui.spaces.settings.DisplaySettings.systeme_automatique_748d0b")}
            </option>
          </UiSelect>
        </label>

        <label className="space-field">
          <span>{t("ui.spaces.settings.DisplaySettings.taille_du_texte_de_l_interfa_4dd073")}</span>
          <UiSelect
            aria-label={t("ui.spaces.settings.DisplaySettings.taille_du_texte_de_l_interfa_4dd073")}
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
            data-testid="display-settings-select-taille-du-texte-de-l-interfa"
          >
            <option value="100">
              {t("ui.spaces.settings.DisplaySettings.100_taille_par_defaut_5289d3")}
            </option>
            <option value="125">125 %</option>
            <option value="150">150 %</option>
            <option value="200">200 %</option>
          </UiSelect>
        </label>

        <label className="space-field">
          <span>{t("ui.spaces.settings.DisplaySettings.raccourcis_clavier_des_espac_819aab")}</span>
          <UiSelect
            aria-label={t("ui.spaces.settings.DisplaySettings.raccourcis_clavier_des_espac_819aab")}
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
            data-testid="display-settings-select-raccourcis-clavier-des-espac"
          >
            <option value="single_key">
              {t("ui.spaces.settings.DisplaySettings.touches_1_a_0_2a2cf3")}
            </option>
            <option value="alt_modifier">
              {t("ui.spaces.settings.DisplaySettings.alt_touches_1_a_0_b379ba")}
            </option>
            <option value="disabled">
              {t("ui.spaces.settings.DisplaySettings.desactives_998278")}
            </option>
          </UiSelect>
        </label>

        <label className="space-field">
          <span>{t("m321.display.diagnosticModeTitle")}</span>
          <UiSelect
            aria-label={t("m321.display.diagnosticModeTitle")}
            data-testid="display-diagnostic-ipc-toggle"
            className="control-input"
            value={diagnosticIpcMode ? "1" : "0"}
            onChange={(e) => {
              const next = e.currentTarget.value === "1";
              writeDiagnosticIpcModePreference(next);
              const actual = readDiagnosticIpcModePreference();
              const persisted = actual === next;
              inMemoryRef.current.diagnosticIpcMode = actual;
              setDiagnosticIpcMode(actual);
              markPreferencePersistence("diagnosticIpcMode", persisted);
            }}
          >
            <option value="0">{t("m321.display.diagnosticModeDisabled")}</option>
            <option value="1">{t("m321.display.diagnosticModeEnabled")}</option>
          </UiSelect>
          <span className="space-muted">{t("m321.display.diagnosticModeDesc")}</span>
        </label>
      </div>
    </section>
  );
}
