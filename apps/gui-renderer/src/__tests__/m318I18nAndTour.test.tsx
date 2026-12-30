// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { LanguageSelector } from "../components/LanguageSelector";
import { RemoteAuthGate, SSO_SILENT_TRIED_STORAGE_KEY } from "../components/RemoteAuthGate";
import { TopBar } from "../components/TopBar";
import { ChatSpace } from "../spaces/ChatSpace";
import { OvptAppSwitcher } from "../components/suite/OvptAppSwitcher";
import { resolveOvptSuiteContext } from "../components/suite/ovptSuiteContext";
import { OvptGuidedTour } from "../components/tour/OvptGuidedTour";
import {
  getTourStorageKey,
  isTourCompleted,
  resetTourMemoryForTests,
  setTourCompleted,
  shouldAutoStartTour,
  type OvptTourStep,
} from "../components/tour/tour-types";
import { buildUnleashTourSteps, resolveUnleashTourRole } from "../components/tour/unleashTourSteps";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { HumanTime } from "../components/ui/HumanTime";
import {
  appendUiLocalesParam,
  DEFAULT_LOCALE,
  formatCurrency,
  formatDate,
  formatNumber,
  getActiveLocale,
  I18nProvider,
  OVPT_LOCALE_COOKIE,
  OVPT_LOCALE_STORAGE_KEY,
  readLocaleCookie,
  resetLocaleForTests,
  resolveInitialLocale,
  resolveParentCookieDomain,
  setActiveLocale,
  SUPPORTED_LOCALES,
  t,
  useI18n,
  writeLocaleCookie,
  type LocaleDefinition,
} from "../i18n";
import {
  formatLocalizedDateTime,
  formatLocalizedLocaleString,
  formatLocalizedNumber,
  formatLocalizedTimeString,
  getRelativeTimeFormatter,
} from "../i18n/formatters";
import enMessages from "../i18n/locales/en.json";
import frMessages from "../i18n/locales/fr.json";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import { formatUsdMicros } from "../ipc/usdAmount";
import type { WebAuthStatus } from "../ipc/webBridge";
import { FixtureTransport } from "../test/fixtureTransport";

const SRC_ROOT = path.resolve(__dirname, "..");

function walkSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["__tests__", "test", "generated", "generated-gui"].includes(entry.name)) {
        continue;
      }
      walkSourceFiles(full, acc);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      acc.push(full);
    }
  }
  return acc;
}

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)) {
    const name = match[1];
    if (name) {
      names.add(name);
    }
  }
  return [...names].sort();
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openProviderSettings: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
    ...overrides,
  };
}

function makeAuthStatus(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: true,
    actor_label: "oidc:louis",
    display_name: "Louis Opérateur",
    csrf_token: "csrf-m318",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    ...overrides,
  };
}

function okQuery(result: unknown) {
  return {
    request_id: "00000000-0000-4000-8000-000000000318",
    watermark: { stream_id: "00000000-0000-4000-8000-000000000318", sequence: 1 },
    result,
  };
}

describe("M318 — Blocking CI i18n, Suite, Guided Tour, UNLEASH-B01 & UNLEASH-B02", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    document.cookie = `${OVPT_LOCALE_COOKIE}=; Path=/; Max-Age=0`;
    document.cookie = "ovpt_lang=; Path=/; Max-Age=0";
    resetLocaleForTests();
    resetTourMemoryForTests();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetLocaleForTests();
    resetTourMemoryForTests();
  });

  describe("1. i18n Dictionary Parity & Static Hygiene Gates (Blocking)", () => {
    it("enforces exact key parity, zero empty strings, and exact {{placeholder}} parity across all SUPPORTED_LOCALES", () => {
      expect(SUPPORTED_LOCALES.length).toBeGreaterThanOrEqual(2);
      expect(DEFAULT_LOCALE).toBe("fr");

      const reference: LocaleDefinition = SUPPORTED_LOCALES[0];
      const refMessages = reference.messages;
      const refKeys = Object.keys(refMessages).sort();
      expect(refKeys.length).toBeGreaterThan(4000);

      for (const localeDef of SUPPORTED_LOCALES as readonly LocaleDefinition[]) {
        const curMessages = localeDef.messages;
        const keys = Object.keys(curMessages).sort();
        expect(keys).toEqual(refKeys);

        for (const key of refKeys) {
          const val = curMessages[key];
          expect(val, `Empty translation for ${localeDef.code}:${key}`).toBeTruthy();
          expect(
            val?.trim().length,
            `Whitespace-only translation for ${localeDef.code}:${key}`,
          ).toBeGreaterThan(0);

          const refPh = extractPlaceholders(refMessages[key] ?? "");
          const curPh = extractPlaceholders(val ?? "");
          expect(curPh, `Placeholder mismatch on ${localeDef.code}:${key}`).toEqual(refPh);
        }
      }

      // Zero stray French accented glyphs in English dictionary
      const frenchAccentRe = /[àâäéèêëîïôöùûüÿçœæ«»ÀÂÄÉÈÊËÎÏÔÖÙÛÜŸÇŒÆ]/;
      const accentedEnKeys = Object.entries(enMessages)
        .filter(([, val]) => frenchAccentRe.test(val))
        .map(([key]) => key);
      expect(accentedEnKeys).toEqual([]);

      // Exact suite description for Unleash (Louis requirement)
      expect(frMessages["suite.apps.unleash.desc"]).toBe("Atelier d’agents IA");
      expect(enMessages["suite.apps.unleash.desc"]).toBe("AI agent studio");
    });

    it("enforces zero binary locale conditionals (locale === 'fr' / isFr / lang === 'en'), zero hardcoded Intl('fr'), zero external URL literals in airgap kits, and zero inline JSX style={{}} in M318 widgets", () => {
      const files = walkSourceFiles(SRC_ROOT);
      expect(files.length).toBeGreaterThan(100);

      const ternaryRe =
        /\b(locale|lang|language|activeLocale)\s*(===|!==|==|!=)\s*["'](fr|en)["']|\bisFr\b|\bisEn\b/;
      const intlFrRe =
        /(new\s+Intl\.[A-Za-z]+\(\s*["']fr|\.toLocale(?:Date|Time)?String\(\s*["']fr)/;

      const ternaryViolations: string[] = [];
      const intlViolations: string[] = [];

      for (const file of files) {
        const rel = path.relative(SRC_ROOT, file);
        const content = fs.readFileSync(file, "utf8");
        const lines = content.split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (ternaryRe.test(line)) {
            ternaryViolations.push(`${rel}:${String(idx + 1)}: ${line.trim()}`);
          }
          if (!rel.startsWith(`i18n${path.sep}`) && intlFrRe.test(line)) {
            intlViolations.push(`${rel}:${String(idx + 1)}: ${line.trim()}`);
          }
        });
      }

      expect(ternaryViolations).toEqual([]);
      expect(intlViolations).toEqual([]);

      // Airgap strict hygiene: zero hardcoded https://localhost or external URLs
      const cookieSource = fs.readFileSync(path.join(SRC_ROOT, "i18n/ovptLocaleCookie.ts"), "utf8");
      const suiteSource = fs.readFileSync(
        path.join(SRC_ROOT, "components/suite/ovptSuiteContext.ts"),
        "utf8",
      );
      expect(cookieSource).not.toMatch(/https?:\/\//i);
      expect(suiteSource).not.toMatch(/https?:\/\//i);

      // Zero inline JSX style={{}} in M318 shared widgets
      for (const widget of [
        "components/tour/OvptGuidedTour.tsx",
        "components/suite/OvptAppSwitcher.tsx",
        "components/LanguageSelector.tsx",
      ]) {
        const src = fs.readFileSync(path.join(SRC_ROOT, widget), "utf8");
        expect(src, `Inline style={{}} found in ${widget}`).not.toContain("style={{");
      }
    });
  });

  describe("2. Extensibility (3rd Locale) & Live DOM Switching", () => {
    it("supports registering a 3rd locale (de) + RTL (ar) dynamically, with fallback active -> en -> fr -> key and live DOM updates without reload", () => {
      const deLocale: LocaleDefinition = {
        code: "de",
        label: "DE",
        nativeLabel: "Deutsch",
        htmlLang: "de",
        intlLocale: "de-DE",
        dir: "ltr",
        messages: {
          "nav.dest.chat": "Eine Frage stellen",
          "topbar.themeDarkAria": "Dunklen Modus aktivieren",
          "lang.selectorAria": "Aktive Sprache: {{language}}",
          "lang.menuLabel": "Sprache wählen",
        },
      };
      const arLocale: LocaleDefinition = {
        code: "ar",
        label: "AR",
        nativeLabel: "العربية",
        htmlLang: "ar",
        intlLocale: "ar-SA",
        dir: "rtl",
        messages: {
          "nav.dest.chat": "طرح سؤال",
          "lang.selectorAria": "اللغة النشطة: {{language}}",
          "lang.menuLabel": "اختر اللغة",
        },
      };
      const extendedLocales: readonly LocaleDefinition[] = [
        ...SUPPORTED_LOCALES,
        deLocale,
        arLocale,
      ];

      function Probe() {
        const i18n = useI18n();
        return (
          <div>
            <LanguageSelector testId="probe-lang" />
            <span data-testid="probe-chat">{i18n.t("nav.dest.chat")}</span>
            <span data-testid="probe-fallback-en">{i18n.t("nav.enterprise.skills")}</span>
            <span data-testid="probe-missing">{i18n.t("nonexistent.demo.key")}</span>
            <span data-testid="probe-usd">{formatUsdMicros(1_250_000)}</span>
            <span data-testid="probe-date">
              {i18n.formatDate(new Date("2026-05-15T10:30:00Z"), { dateStyle: "medium" })}
            </span>
            <span data-testid="probe-num">{i18n.formatNumber(12345.67)}</span>
            <span data-testid="probe-curr">{i18n.formatCurrency(42.5, "USD")}</span>
            <HumanTime value={Date.now() - 120_000} />
          </div>
        );
      }

      render(
        <I18nProvider locales={extendedLocales}>
          <Probe />
        </I18nProvider>,
      );

      // Default locale without explicit preference = 'fr'
      expect(getActiveLocale()).toBe("fr");
      expect(document.documentElement.lang).toBe("fr");
      expect(document.documentElement.dir).toBe("ltr");
      expect(screen.getByTestId("probe-lang-trigger")).toHaveTextContent("FR");
      expect(screen.getByTestId("probe-chat")).toHaveTextContent("Poser une question");

      // Open selector: all 4 locales rendered dynamically
      fireEvent.click(screen.getByTestId("probe-lang-trigger"));
      expect(screen.getByTestId("probe-lang-option-fr")).toHaveAttribute("aria-checked", "true");
      expect(screen.getByTestId("probe-lang-option-en")).toBeInTheDocument();
      expect(screen.getByTestId("probe-lang-option-de")).toBeInTheDocument();
      expect(screen.getByTestId("probe-lang-option-ar")).toBeInTheDocument();

      // Switch to EN live
      fireEvent.click(screen.getByTestId("probe-lang-option-en"));
      expect(screen.getByTestId("probe-lang-trigger")).toHaveTextContent("EN");
      expect(screen.getByTestId("probe-chat")).toHaveTextContent("Ask a question");
      expect(document.documentElement.lang).toBe("en");
      expect(window.localStorage.getItem(OVPT_LOCALE_STORAGE_KEY)).toBe("en");

      // Switch to 3rd locale DE live: uses DE message, falls back to EN for missing key, then key itself
      fireEvent.click(screen.getByTestId("probe-lang-trigger"));
      fireEvent.click(screen.getByTestId("probe-lang-option-de"));
      expect(screen.getByTestId("probe-lang-trigger")).toHaveTextContent("DE");
      expect(screen.getByTestId("probe-chat")).toHaveTextContent("Eine Frage stellen");
      expect(screen.getByTestId("probe-fallback-en")).toHaveTextContent("Skills");
      expect(screen.getByTestId("probe-missing")).toHaveTextContent("nonexistent.demo.key");
      expect(document.documentElement.lang).toBe("de");

      // Switch to RTL AR locale: syncs documentElement.dir = "rtl"
      fireEvent.click(screen.getByTestId("probe-lang-trigger"));
      fireEvent.click(screen.getByTestId("probe-lang-option-ar"));
      expect(document.documentElement.lang).toBe("ar");
      expect(document.documentElement.dir).toBe("rtl");
      expect(screen.getByTestId("probe-chat")).toHaveTextContent("طرح سؤال");

      // Escape closes open menu cleanly
      fireEvent.click(screen.getByTestId("probe-lang-trigger"));
      expect(screen.getByTestId("probe-lang-menu")).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("probe-lang-menu")).not.toBeInTheDocument();
    });

    it("resolves ?lang=, legacy storage migration (ovpt_lang), and locale-aware Intl formatters", () => {
      // Legacy storage fallback
      window.localStorage.setItem("ovpt_lang", "en");
      expect(resolveInitialLocale()).toBe("en");

      // Query param overrides storage
      window.history.replaceState(null, "", "/?lang=fr");
      expect(resolveInitialLocale()).toBe("fr");

      // Formatters react immediately to locale switches
      const sampleDate = new Date("2026-06-10T14:20:00Z");
      setActiveLocale("en", { persist: false });
      expect(formatDate(sampleDate, { month: "long" })).toMatch(/June/i);
      expect(formatNumber(1234.5)).toContain("1,234.5");
      expect(formatCurrency(9.99, "USD")).toContain("9.99");
      expect(formatLocalizedDateTime(sampleDate, "test-m", { month: "long" })).toMatch(/June/i);
      expect(formatLocalizedLocaleString(sampleDate)).toBeTruthy();
      expect(formatLocalizedTimeString(sampleDate)).toBeTruthy();
      expect(formatLocalizedNumber(2500)).toBeTruthy();
      expect(getRelativeTimeFormatter().format(-2, "minute")).toMatch(/2 minutes ago/i);

      setActiveLocale("fr", { persist: false });
      expect(formatDate(sampleDate, { month: "long" })).toMatch(/juin/i);
      expect(getRelativeTimeFormatter().format(-2, "minute")).toMatch(/2 minutes/i);
    });
  });

  describe("3. SUITE-B02 — Cross-Subdomain Cookie & OIDC ui_locales", () => {
    it("resolves dynamic parent cookie domains with zero hardcoded hosts", () => {
      expect(resolveParentCookieDomain("unleash.cloud.demo.ovpt.ai")).toBe(".demo.ovpt.ai");
      expect(resolveParentCookieDomain("unleash.airgap.acme.corp")).toBe(".acme.corp");
      expect(resolveParentCookieDomain("unleash.qa.k8s.home.arpa")).toBe(".qa.k8s.home.arpa");
      expect(resolveParentCookieDomain("unleash-airgap.dev.k8s.home.arpa")).toBe(
        ".dev.k8s.home.arpa",
      );
      expect(resolveParentCookieDomain("localhost")).toBeNull();
      expect(resolveParentCookieDomain("tauri.localhost")).toBeNull();
      expect(resolveParentCookieDomain("127.0.0.1")).toBeNull();
      expect(resolveParentCookieDomain("::1")).toBeNull();
      expect(resolveParentCookieDomain("example.com")).toBeNull();
    });

    it("reads/writes ovpt_locale cookie (with ovpt_lang fallback) and appends ui_locales cleanly", () => {
      expect(readLocaleCookie("foo=bar; ovpt_lang=en")).toBe("en");
      expect(readLocaleCookie("ovpt_lang=fr; ovpt_locale=en")).toBe("en");
      expect(readLocaleCookie("")).toBeNull();

      writeLocaleCookie("en", { hostname: "localhost", protocol: "http:" });
      expect(readLocaleCookie()).toBe("en");

      expect(appendUiLocalesParam("/api/v1/auth/oidc/login?return_to=%2Fchat", "en")).toBe(
        "/api/v1/auth/oidc/login?return_to=%2Fchat&ui_locales=en",
      );
      expect(appendUiLocalesParam("/login#section", "fr")).toBe("/login?ui_locales=fr#section");
      expect(appendUiLocalesParam("/login?ui_locales=de", "en")).toBe("/login?ui_locales=de");
      expect(appendUiLocalesParam("", "en")).toBe("");
    });

    it("renders RemoteAuthGate with LanguageSelector and switches all auth UI to English live", () => {
      window.sessionStorage.setItem(SSO_SILENT_TRIED_STORAGE_KEY, "1");
      const authStatus = makeAuthStatus({
        authenticated: false,
        auth_mode: "oidc",
      });

      render(
        <I18nProvider>
          <RemoteAuthGate
            authStatus={authStatus}
            sessionExpired={false}
            theme="dark"
            onToggleTheme={vi.fn()}
            onRetryStatus={vi.fn(() => Promise.resolve("authenticated" as const))}
            onSubmitLogin={vi.fn(() => Promise.resolve(authStatus))}
            onAuthenticated={vi.fn()}
            oidcLoginUrl="/api/v1/auth/oidc/login"
            onNavigateUrl={vi.fn()}
          />
        </I18nProvider>,
      );

      expect(screen.getByTestId("remote-auth-language-selector")).toBeInTheDocument();
      expect(screen.getByTestId("remote-auth-oidc-button")).toHaveTextContent(
        "Se connecter avec OVPT SSO",
      );

      fireEvent.click(screen.getByTestId("remote-auth-language-selector-trigger"));
      fireEvent.click(screen.getByTestId("remote-auth-language-selector-option-en"));

      expect(screen.getByTestId("remote-auth-oidc-button")).toHaveTextContent(
        "Sign in with OVPT SSO",
      );
      expect(screen.getByText(/Sign-in required/i)).toBeInTheDocument();
    });
  });

  describe("4. SUITE-B01 — Dynamic OVPT Suite URL Matrix & OvptAppSwitcher", () => {
    it("resolves cloud.demo, airgap.demo, dev/qa cloud & airgap, standalone, custom, and localhost accurately", () => {
      // 1. Public Cloud Demo: 6 apps, NO ops-console, portal = rootDomain
      const cloudDemo = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash.cloud.demo.ovpt.ai", port: "" },
      });
      expect(cloudDemo.lane).toBe("cloud");
      expect(cloudDemo.isPublicDemo).toBe(true);
      expect(cloudDemo.portalUrl).toBe("https://demo.ovpt.ai");
      expect(cloudDemo.byId.unleash).toBe("https://unleash.cloud.demo.ovpt.ai");
      expect(cloudDemo.byId["ai-guard"]).toBe("https://ai-guard.cloud.demo.ovpt.ai");
      expect(cloudDemo.byId["ops-console"]).toBeUndefined();
      expect(cloudDemo.apps).toHaveLength(6);

      // 2. Public Airgap Demo: strict airgap isolation, 0 cloud URLs, NO ops-console
      const airgapDemo = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash.airgap.demo.ovpt.ai", port: "" },
      });
      expect(airgapDemo.lane).toBe("airgap");
      expect(airgapDemo.isPublicDemo).toBe(true);
      expect(airgapDemo.byId["ops-console"]).toBeUndefined();
      for (const app of airgapDemo.apps) {
        expect(app.url).toContain(".airgap.demo.ovpt.ai");
        expect(app.url).not.toContain(".cloud.");
      }

      // 3. Enterprise Airgap (non-demo): includes ops-console + strict airgap isolation
      const airgapEnterprise = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash.airgap.acme.corp", port: "" },
      });
      expect(airgapEnterprise.lane).toBe("airgap");
      expect(airgapEnterprise.isPublicDemo).toBe(false);
      expect(airgapEnterprise.byId["ops-console"]).toBe("https://ops.acme.corp");
      expect(airgapEnterprise.byId.hector).toBe("https://hector.airgap.acme.corp");

      // 4. DEV K8s Cloud
      const devCloud = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash.dev.k8s.home.arpa", port: "" },
      });
      expect(devCloud.lane).toBe("cloud");
      expect(devCloud.byId.dam).toBe("https://dam.dev.k8s.home.arpa");
      expect(devCloud.byId["ops-console"]).toBe("https://ops.dev.k8s.home.arpa");
      expect(devCloud.apps).toHaveLength(7);

      // 5. DEV K8s Airgap: strict -airgap suffix, 0 cloud links
      const devAirgap = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash-airgap.dev.k8s.home.arpa", port: "" },
      });
      expect(devAirgap.lane).toBe("airgap");
      expect(devAirgap.byId["ai-guard"]).toBe("https://ai-guard-airgap.dev.k8s.home.arpa");
      expect(devAirgap.byId.scribe).toBe("https://scribe-airgap.dev.k8s.home.arpa");
      expect(devAirgap.byId["ops-console"]).toBe("https://ops.dev.k8s.home.arpa");

      // 6. QA K8s Cloud & Airgap
      const qaCloud = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash.qa.k8s.home.arpa", port: "" },
      });
      expect(qaCloud.byId.hector).toBe("https://hector.qa.k8s.home.arpa");
      const qaAirgap = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: "unleash-airgap.qa.k8s.home.arpa", port: "" },
      });
      expect(qaAirgap.byId.hector).toBe("https://hector-airgap.qa.k8s.home.arpa");

      // 7. Standalone lane: ONLY DAM + Scribe
      const standalone = resolveOvptSuiteContext({
        currentApp: "dam",
        location: { protocol: "https:", hostname: "dam-standalone.acme.corp", port: "" },
      });
      expect(standalone.lane).toBe("standalone");
      expect(standalone.apps.map((a) => a.id)).toEqual(["dam", "scribe"]);
      expect(standalone.byId.scribe).toBe("https://scribe-dam-standalone.acme.corp");

      // 8. Localhost without overrides: hidden (0 apps)
      const localEmpty = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "http:", hostname: "localhost", port: "4173" },
      });
      expect(localEmpty.isLocalhost).toBe(true);
      expect(localEmpty.apps).toHaveLength(0);

      // 9. Localhost with overrides (blocks unsafe protocols)
      const localWithOverrides = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "http:", hostname: "127.0.0.1", port: "4173" },
        overrides: {
          unleash: "http://127.0.0.1:4173/",
          "ai-guard": "http://127.0.0.1:4174",
          hector: "javascript:alert(1)",
          portal: "http://127.0.0.1:4170",
        },
      });
      expect(localWithOverrides.apps.map((a) => a.id)).toEqual(["ai-guard", "unleash"]);
      expect(localWithOverrides.byId.hector).toBeUndefined();
      expect(localWithOverrides.portalUrl).toBe("http://127.0.0.1:4170");
    });

    it("renders OvptAppSwitcher popover interactively in FR & EN and hides cleanly when single/local", () => {
      // Hidden on localhost without overrides
      const { rerender } = render(
        <I18nProvider>
          <OvptAppSwitcher
            currentApp="unleash"
            locationOverride={{ protocol: "http:", hostname: "localhost", port: "4173" }}
            t={t}
          />
        </I18nProvider>,
      );
      expect(screen.queryByTestId("ovpt-app-switcher-trigger")).not.toBeInTheDocument();

      // Visible on multi-app OVPT domain
      rerender(
        <I18nProvider>
          <OvptAppSwitcher
            currentApp="unleash"
            locationOverride={{
              protocol: "https:",
              hostname: "unleash.cloud.demo.ovpt.ai",
              port: "",
            }}
            t={t}
          />
        </I18nProvider>,
      );
      const trigger = screen.getByTestId("ovpt-app-switcher-trigger");
      fireEvent.click(trigger);

      const menu = screen.getByTestId("ovpt-app-switcher-menu");
      expect(within(menu).getByText("Atelier d’agents IA")).toBeInTheDocument();
      expect(within(menu).getByText("Retour au portail OVPT")).toBeInTheDocument();
      expect(screen.getByTestId("ovpt-app-link-unleash")).toHaveAttribute("aria-current", "page");
      expect(screen.queryByTestId("ovpt-app-link-ops-console")).not.toBeInTheDocument();

      // Switch to EN live
      act(() => {
        setActiveLocale("en", { persist: false });
      });
      rerender(
        <I18nProvider initialLocale="en">
          <OvptAppSwitcher
            currentApp="unleash"
            locationOverride={{
              protocol: "https:",
              hostname: "unleash.cloud.demo.ovpt.ai",
              port: "",
            }}
            t={t}
          />
        </I18nProvider>,
      );
      expect(screen.getByText("AI agent studio")).toBeInTheDocument();
      expect(screen.getByText("Back to OVPT Portal")).toBeInTheDocument();

      // Escape closes switcher
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("ovpt-app-switcher-menu")).not.toBeInTheDocument();
    });
  });

  describe("5. OvptGuidedTour — Reactive Tour, Roles, E2E Safety & Persistence", () => {
    it("respects navigator.webdriver, ?tour=off, ?tour=on, and ovpt.tour.unleash.v1.completed persistence", () => {
      expect(getTourStorageKey("unleash")).toBe("ovpt.tour.unleash.v1.completed");

      // Under webdriver (default in setup.ts): never auto-starts
      expect(shouldAutoStartTour("unleash")).toBe(false);

      // Explicit ?tour=on overrides webdriver
      window.history.replaceState(null, "", "/?tour=on");
      expect(shouldAutoStartTour("unleash")).toBe(true);

      // Explicit ?tour=off always disables
      window.history.replaceState(null, "", "/?tour=off");
      expect(shouldAutoStartTour("unleash")).toBe(false);

      // Real user browser (webdriver=false): auto-starts once, then persists completed
      window.history.replaceState(null, "", "/");
      Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
      expect(shouldAutoStartTour("unleash")).toBe(true);
      expect(shouldAutoStartTour("unleash", true)).toBe(false);

      setTourCompleted("unleash", true);
      expect(isTourCompleted("unleash")).toBe(true);
      expect(window.localStorage.getItem("ovpt.tour.unleash.v1.completed")).toBe("1");
      expect(shouldAutoStartTour("unleash")).toBe(false);

      setTourCompleted("unleash", false);
      expect(isTourCompleted("unleash")).toBe(false);
    });

    it("resolves standard (7 steps), enterprise_k8s (AI-Guard callout), and readonly (5 steps) role variants", () => {
      expect(
        resolveUnleashTourRole({
          isK8sManaged: false,
          readOnly: false,
        }),
      ).toBe("standard");
      expect(
        resolveUnleashTourRole({
          isK8sManaged: true,
          readOnly: false,
        }),
      ).toBe("enterprise_k8s");
      expect(
        resolveUnleashTourRole({
          isK8sManaged: false,
          readOnly: true,
        }),
      ).toBe("readonly");

      const stdSteps = buildUnleashTourSteps({ isK8sManaged: false, projectCount: 2 });
      const k8sSteps = buildUnleashTourSteps({ isK8sManaged: true, projectCount: 1 });
      const roSteps = stdSteps.filter(
        (step) => !step.roles || step.roles.includes("all") || step.roles.includes("readonly"),
      );

      expect(stdSteps).toHaveLength(7);
      expect(k8sSteps).toHaveLength(7);
      expect(roSteps).toHaveLength(5);
      expect(k8sSteps[0]?.calloutKey).toBe("tour.unleash.confinedBadge");
      expect(k8sSteps[1]?.target).toBe('[data-testid="persistent-workspace-banner"]');
      expect(stdSteps[stdSteps.length - 1]?.calloutKey).toBe("tour.unleash.suiteCallout");
    });

    it("supports Next/Prev, reactive click advancement, modal auto-pause, Escape/Skip, Finish persistence, and FR/EN rendering", async () => {
      const steps: readonly OvptTourStep[] = [
        {
          id: "step-click",
          target: '[data-tour="sample-btn"]',
          titleKey: "tour.unleash.welcome.title",
          bodyKey: "tour.unleash.welcome.bodyK8s",
          hintKey: "tour.unleash.contextSelector.hint",
          calloutKey: "tour.unleash.confinedBadge",
          reactiveTrigger: { type: "click", selector: '[data-tour="sample-btn"]' },
        },
        {
          id: "step-route",
          titleKey: "tour.unleash.activityAndSuite.title",
          bodyKey: "tour.unleash.activityAndSuite.body",
          calloutKey: "tour.unleash.suiteCallout",
          reactiveTrigger: { type: "route", match: /^\/workflows/ },
        },
      ];

      const onClose = vi.fn();
      const onComplete = vi.fn();

      const { rerender } = render(
        <I18nProvider>
          <div>
            <button type="button" data-tour="sample-btn">
              Target Action
            </button>
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              onComplete={onComplete}
              t={t}
              currentRoute="/chat"
            />
          </div>
        </I18nProvider>,
      );

      // Step 1 rendered in FR with AI-Guard callout
      const popover = screen.getByTestId("ovpt-tour-popover");
      expect(popover).toHaveAttribute("data-step-id", "step-click");
      expect(screen.getByTestId("ovpt-tour-callout")).toHaveTextContent("Confiné par AI-Guard");
      expect(within(popover).getByText(/Bienvenue dans OVPT · Unleash/i)).toBeInTheDocument();

      // Switch to EN live
      act(() => {
        setActiveLocale("en", { persist: false });
      });
      rerender(
        <I18nProvider initialLocale="en">
          <div>
            <button type="button" data-tour="sample-btn">
              Target Action
            </button>
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              onComplete={onComplete}
              t={t}
              currentRoute="/chat"
            />
          </div>
        </I18nProvider>,
      );
      expect(screen.getByTestId("ovpt-tour-callout")).toHaveTextContent("Confined by AI-Guard");

      // Auto-pause when a conflicting modal dialog opens
      rerender(
        <I18nProvider initialLocale="en">
          <div>
            <button type="button" data-tour="sample-btn">
              Target Action
            </button>
            <div role="dialog" aria-modal="true" data-testid="blocking-modal">
              Modal
            </div>
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              onComplete={onComplete}
              t={t}
              currentRoute="/chat"
            />
          </div>
        </I18nProvider>,
      );
      await waitFor(() => {
        expect(screen.queryByTestId("ovpt-tour-popover")).not.toBeInTheDocument();
      });

      // Resumes when modal closes
      rerender(
        <I18nProvider initialLocale="en">
          <div>
            <button type="button" data-tour="sample-btn">
              Target Action
            </button>
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              onComplete={onComplete}
              t={t}
              currentRoute="/chat"
            />
          </div>
        </I18nProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute(
          "data-step-id",
          "step-click",
        );
      });

      // Reactive click on target advances automatically to step 2
      fireEvent.click(screen.getByText("Target Action"));
      await waitFor(
        () => {
          expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute(
            "data-step-id",
            "step-route",
          );
        },
        { timeout: 1500 },
      );
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveTextContent("In the OVPT Suite");

      // Previous returns to step 1
      fireEvent.click(screen.getByTestId("ovpt-tour-prev"));
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute("data-step-id", "step-click");

      // Next advances to step 2, then Finish persists completion
      fireEvent.click(screen.getByTestId("ovpt-tour-next"));
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute("data-step-id", "step-route");
      fireEvent.click(screen.getByTestId("ovpt-tour-next"));

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(isTourCompleted("unleash")).toBe(true);
    });

    it("closes on Escape key, advances on ArrowRight/ArrowLeft, handles input & route reactive triggers, and marks completed on Skip", async () => {
      const steps: readonly OvptTourStep[] = [
        {
          id: "step-input",
          target: '[data-tour="sample-input"]',
          titleKey: "tour.unleash.chatComposer.title",
          bodyKey: "tour.unleash.chatComposer.body",
          reactiveTrigger: { type: "input", selector: '[data-tour="sample-input"]' },
        },
        {
          id: "step-route",
          titleKey: "tour.unleash.skillsStudio.title",
          bodyKey: "tour.unleash.skillsStudio.body",
          reactiveTrigger: { type: "route", match: "/skills" },
        },
        {
          id: "step-final",
          titleKey: "tour.unleash.activityAndSuite.title",
          bodyKey: "tour.unleash.activityAndSuite.body",
          reactiveTrigger: { type: "manual" },
        },
      ];
      const onClose = vi.fn();
      const { rerender } = render(
        <I18nProvider>
          <div>
            <input data-tour="sample-input" aria-label="Prompt" />
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              t={t}
              currentRoute="/chat"
            />
          </div>
        </I18nProvider>,
      );

      // Reactive input trigger advances to step-route
      fireEvent.input(screen.getByLabelText("Prompt"), { target: { value: "Hello" } });
      await waitFor(
        () => {
          expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute(
            "data-step-id",
            "step-route",
          );
        },
        { timeout: 1500 },
      );

      // Reactive route trigger advances to step-final
      rerender(
        <I18nProvider>
          <div>
            <input data-tour="sample-input" aria-label="Prompt" />
            <OvptGuidedTour
              productKey="unleash"
              steps={steps}
              isOpen
              onClose={onClose}
              t={t}
              currentRoute="/skills"
            />
          </div>
        </I18nProvider>,
      );
      await waitFor(
        () => {
          expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute(
            "data-step-id",
            "step-final",
          );
        },
        { timeout: 1500 },
      );

      // Keyboard ArrowLeft & ArrowRight navigation
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute("data-step-id", "step-route");
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveAttribute("data-step-id", "step-final");

      // Skip button persists completion
      fireEvent.click(screen.getByTestId("ovpt-tour-skip"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(isTourCompleted("unleash")).toBe(true);

      // Escape key also closes
      setTourCompleted("unleash", false);
      const onCloseEsc = vi.fn();
      rerender(
        <I18nProvider>
          <OvptGuidedTour
            productKey="unleash"
            steps={steps}
            isOpen
            onClose={onCloseEsc}
            t={t}
            currentRoute="/chat"
          />
        </I18nProvider>,
      );
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onCloseEsc).toHaveBeenCalledTimes(1);
      expect(isTourCompleted("unleash")).toBe(true);
    });
  });

  describe("6. UNLEASH-B01 (Option A), UNLEASH-B02 (Chat J0 Quickstart) & Seau A Verification", () => {
    it("UNLEASH-B01: renders 1 unified hierarchical context selector, fuses network into GlobalHealthPill, and puts Sign out inside Profile menu", async () => {
      const transport = new FixtureTransport({
        queries: {
          GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
          ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
          InspectRecovery: okQuery({ items: [] }),
          ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        },
      });
      const onLogout = vi.fn();
      const onStartTour = vi.fn();
      const onSelectDataWorkspace = vi.fn();
      const onCreate = vi.fn();
      const onCreateWorkspace = vi.fn();
      const remoteSession = makeAuthStatus({
        data_workspace_scope: {
          workspace_id: "ws-fin",
          slug: "finance",
          label: "Direction Finance",
          allow_public_workspace_read: true,
          confined: false,
          authorized_workspaces: ["finance", "legal"],
        },
      });

      render(
        <I18nProvider>
          <RuntimeContext.Provider
            value={makeRuntime({
              remoteSession,
              dataWorkspaceScope: remoteSession.data_workspace_scope ?? null,
            })}
          >
            <TopBar
              projects={[
                {
                  id: "proj-1",
                  name: "Projet Alpha",
                  description: "",
                  weight: 1,
                  primaryRootPath: "/srv/alpha",
                  sources: [],
                  repositories: [],
                  revision: 1,
                },
              ]}
              workspaces={[
                {
                  id: "w-1",
                  projectId: "proj-1",
                  rootPath: "/srv/alpha",
                  status: "active",
                  repoId: null,
                  worktreeId: null,
                },
              ]}
              projectId="proj-1"
              workspace={{
                id: "w-1",
                projectId: "proj-1",
                rootPath: "/srv/alpha",
                status: "active",
                repoId: null,
                worktreeId: null,
              }}
              onSelect={vi.fn()}
              onCreate={onCreate}
              onCreateWorkspace={onCreateWorkspace}
              gitState="clean"
              gitBranch="main"
              onMenu={vi.fn()}
              navExpanded
              onPalette={vi.fn()}
              onStartTour={onStartTour}
              theme="dark"
              onTheme={vi.fn()}
              status="connecté"
              statusClass="badge badge-success"
              diagnostics={null}
              projectsError={false}
              workspacesError={false}
              liveStatus="Prêt"
              remoteSession={remoteSession}
              activeDataWorkspace="finance"
              onSelectDataWorkspace={onSelectDataWorkspace}
              onLogout={onLogout}
              renderHealthPill={(connectionDetails) => (
                <GlobalHealthPill
                  transport={transport}
                  connectionState="connected"
                  enabled
                  refreshSignal={0}
                  connectionStatusSummary="Connexion Web · connecté"
                  connectionDetails={connectionDetails}
                />
              )}
            />
          </RuntimeContext.Provider>
        </I18nProvider>,
      );

      // 1. Single hierarchical context trigger replaces 3 separate header selectors
      const ctxTrigger = screen.getByTestId("shell-context-trigger");
      expect(ctxTrigger).toHaveTextContent("Direction Finance");
      expect(ctxTrigger).toHaveTextContent("Projet Alpha");
      expect(ctxTrigger).toHaveTextContent("alpha");

      // Open hierarchical context popover: 3 structured blocks present
      fireEvent.click(ctxTrigger);
      expect(screen.getByTestId("shell-context-popover")).toBeInTheDocument();
      expect(screen.getByTestId("shell-context-block-scope")).toBeInTheDocument();
      expect(screen.getByTestId("shell-context-block-project")).toBeInTheDocument();
      expect(screen.getByTestId("shell-context-block-git")).toBeInTheDocument();

      // Escape closes context popover
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("shell-context-popover")).not.toBeInTheDocument();

      // 2. Network/connection icon fused into GlobalHealthPill (0 standalone connection-popover-trigger)
      expect(screen.queryByTestId("connection-popover-trigger")).not.toBeInTheDocument();
      const healthPill = screen.getByTestId("global-health-pill");
      await waitFor(() => {
        expect(healthPill).toHaveAttribute("aria-label", expect.stringContaining("Opérationnel"));
      });
      fireEvent.click(healthPill);
      expect(screen.getByTestId("global-health-connection-details")).toBeInTheDocument();

      // 3. Logout is NOT loose in the topbar; it lives inside Profile menu (HumanUserChip)
      expect(screen.queryByTestId("remote-logout-button")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("remote-actor-badge"));
      expect(screen.getByTestId("human-user-menu")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("remote-logout-button"));
      expect(onLogout).toHaveBeenCalledTimes(1);

      // 4. Tour trigger & Language selector present in canonical utility zone
      fireEvent.click(screen.getByTestId("topbar-tour-trigger"));
      expect(onStartTour).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("topbar-language-selector")).toBeInTheDocument();
    });

    it("UNLEASH-B02 & Seau A: exposes 3-step J0 quickstart card on unified Chat empty state (FR/EN, collapsible & dismissable) + skip-link + relaunchable tour from App header", async () => {
      const chatTransport = new FixtureTransport({
        queries: {
          ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        },
      });
      const onOpenJourney = vi.fn();

      const { unmount } = render(
        <I18nProvider>
          <RuntimeContext.Provider value={makeRuntime()}>
            <ChatSpace
              transport={chatTransport}
              projectId={null}
              daemonReady
              active
              unifiedMode
              onConfigureModel={vi.fn()}
              onCreateProject={vi.fn()}
              onOpenJourney={onOpenJourney}
            />
          </RuntimeContext.Provider>
        </I18nProvider>,
      );

      // UNLEASH-B02: 3-step J0 quickstart visible directly on unified Chat empty state in FR
      const quickstart = await screen.findByTestId("chat-j0-quickstart");
      expect(within(quickstart).getByText("Démarrer en 3 étapes")).toBeInTheDocument();
      expect(screen.getByTestId("chat-quickstart-step-project")).toBeInTheDocument();
      expect(screen.getByTestId("chat-quickstart-step-prompt")).toBeInTheDocument();
      expect(screen.getByTestId("chat-quickstart-step-tools")).toBeInTheDocument();

      // Switch language live to EN
      act(() => {
        setActiveLocale("en", { persist: false });
      });
      await waitFor(() => {
        expect(
          within(screen.getByTestId("chat-j0-quickstart")).getByText("Get started in 3 steps"),
        ).toBeInTheDocument();
      });

      // Collapse & expand quickstart
      fireEvent.click(screen.getByTestId("chat-quickstart-toggle"));
      expect(screen.queryByTestId("chat-quickstart-step-project")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("chat-quickstart-toggle"));
      expect(screen.getByTestId("chat-quickstart-step-project")).toBeInTheDocument();

      // Dismiss quickstart
      fireEvent.click(screen.getByTestId("chat-quickstart-dismiss"));
      expect(screen.queryByTestId("chat-j0-quickstart")).not.toBeInTheDocument();
      unmount();

      // Full App: Seau A skip-link + live header FR->EN switch + relaunchable guided tour
      act(() => {
        setActiveLocale("fr", { persist: false });
      });
      window.history.replaceState(null, "", "/chat");
      const appTransport = new FixtureTransport({
        queries: {
          GetDaemonStatus: okQuery({ mode: "ready" }),
          ListProjects: okQuery([]),
          ListWorkspaces: okQuery({ items: [] }),
          ListAgents: okQuery([]),
          GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
          ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
          GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
          ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
          InspectRecovery: okQuery({ items: [] }),
        },
      });

      render(
        <I18nProvider>
          <App transport={appTransport} />
        </I18nProvider>,
      );

      expect(screen.getByTestId("skip-to-main")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("topbar-language-selector-trigger"));
      fireEvent.click(screen.getByTestId("topbar-language-selector-option-en"));

      fireEvent.click(screen.getByTestId("topbar-tour-trigger"));
      await waitFor(() => {
        expect(screen.getByTestId("ovpt-tour-popover")).toBeInTheDocument();
      });
      expect(screen.getByTestId("ovpt-tour-popover")).toHaveTextContent(
        "Welcome to OVPT · Unleash",
      );
    });
  });
});
