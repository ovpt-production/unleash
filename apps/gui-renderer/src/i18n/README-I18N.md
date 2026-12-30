# i18n — OVPT · Unleash (`1 fichier = 1 langue`)

Moteur React + TS pur (0 dépendance externe, compatible Tauri Desktop / Web / K8s / Airgap).
Persistance : `?lang=` → `localStorage["ovpt.locale"]` → cookie `ovpt_locale` → repli `fr`.

## Ajouter une 3e langue (ex. `de`) en 2 étapes

1. **Dupliquer le dictionnaire** : copier `src/i18n/locales/en.json` vers `src/i18n/locales/de.json` et traduire les valeurs en conservant les mêmes clés et placeholders `{{...}}`.
2. **Déclarer la langue** dans `src/i18n/locales/index.ts` : importer `deMessages` et ajouter une entrée dans `SUPPORTED_LOCALES` :
   ```ts
   { code: "de", label: "DE", nativeLabel: "Deutsch", htmlLang: "de", intlLocale: "de-DE", dir: "ltr", messages: deMessages }
   ```

Le sélecteur de langue (en-tête, tiroir mobile, `RemoteAuthGate`), `<html lang/dir>`, React Aria et tous les formatters `Intl.*` s'adaptent automatiquement.

## Vérification CI

```bash
pnpm --dir apps/gui-renderer exec vitest run src/__tests__/m318I18nAndTour.test.tsx
```
