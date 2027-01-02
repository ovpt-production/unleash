// SPDX-License-Identifier: Apache-2.0
// L'application seule est remontée. L'adresse, le stockage et la langue du système restent intacts.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { App } from "../App";
import { I18nProvider, resetLocaleForTests } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import { resolveParentCookieDomain } from "../i18n/ovptLocaleCookie";
const original = location.href;
const nav = "shell-nav-tab-workflows";
const runs = "workflows-subnav-views-item-runs";
const lang = () => document.documentElement.lang;
const click = async (key: string) => {
  const node = await screen.findByTestId(key);
  await act(async () => {
    fireEvent.click(node);
    await Promise.resolve();
  });
};
const choose = async (locale: string) => {
  await click("topbar-language-selector-trigger");
  await click("topbar-language-selector-option-" + locale);
  expect(lang()).toBe(locale);
};
function mount() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <App demoMode />
      </ToastProvider>
    </I18nProvider>,
  );
}
beforeEach(() => {
  resetLocaleForTests();
  localStorage.clear();
  sessionStorage.clear();
  document.cookie = "ovpt_locale=; Path=/; Max-Age=0";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", original);
  localStorage.clear();
  sessionStorage.clear();
  document.cookie = "ovpt_locale=; Path=/; Max-Age=0";
});
it.each([
  ["FN01", "/?lang=en", null, "en"],
  ["FN02", "/", "en", "en"],
  ["FN03", "/workflows?lang=en", null, "en"],
  ["FN04", "/?lang=en", "fr", "fr"],
  ["FN05", "/?lang=fr", "en", "en"],
  ["FN06", "/?lang=en&demo=1", "fr", "fr"],
] as const)(
  "%s · Depuis %s puis choix %s, le remontage de Runs garde la langue %s",
  async (_c, path, selector, expected) => {
    history.replaceState(null, "", path);
    const ui = mount();
    await screen.findByTestId(nav);
    expect(lang()).toBe(path.includes("lang=en") ? "en" : "fr");
    if (selector) await choose(selector);
    if (!path.startsWith("/workflows")) await click(nav);
    await click(runs);
    expect(lang()).toBe(expected);
    expect(location.pathname).toContain("/workflows");
    const before = location.pathname + location.search;
    ui.unmount();
    resetLocaleForTests();
    mount();
    await screen.findByTestId(runs);
    expect(lang(), before + " => " + location.pathname + location.search).toBe(expected);
    if (path.includes("demo=1")) expect(new URLSearchParams(location.search).get("demo")).toBe("1");
  },
);
it("FN07 · Changer de langue sur les automatisations puis recharger conserve le mode, le titre et la langue", async () => {
  history.replaceState(null, "", "/workflows?lang=en");
  const ui = mount();
  await click("workflows-subnav-views-item-drafts");
  await click("workflow-mode-automations");
  await choose("fr");
  const title = document.title;
  expect(screen.getByTestId("workflow-mode-automations")).toHaveAttribute("aria-pressed", "true");
  ui.unmount();
  resetLocaleForTests();
  mount();
  const mode = await screen.findByTestId("workflow-mode-automations");
  expect(mode).toHaveAttribute("aria-pressed", "true");
  expect(lang()).toBe("fr");
  expect(document.title).toBe(title);
});
it.each(["cloud", "airgap", "standalone"])(
  "FN08 · Le partage de langue reste identique entre l’atelier nommé et la suite en %s",
  (lane) => {
    const expected = resolveParentCookieDomain("scribe." + lane + ".demo.ovpt.ai");
    expect(expected).toBe(".demo.ovpt.ai");
    for (const app of ["unleash", "ws-ai-guard"]) {
      const host = "w-a1B2c3d4." + app + "." + lane + ".demo.ovpt.ai.";
      expect(resolveParentCookieDomain(host)).toBe(expected);
    }
  },
);
