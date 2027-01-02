// SPDX-License-Identifier: Apache-2.0
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { ToastProvider } from "../components/ui/ToastProvider";
import { I18nProvider } from "../i18n";
import { readThemePreference } from "../ipc/uiPreferences";

const initialURL = location.href;
const initialCookie = Object.getOwnPropertyDescriptor(document, "cookie");
const initialTheme = localStorage.getItem("ovpt_theme");
const initialRoot = {
  theme: document.documentElement.dataset.theme,
  preference: document.documentElement.dataset.themePreference,
};

function available(value: string) {
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => value,
    set: () => undefined,
  });
}
function unavailable() {
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get() {
      throw new Error("preference store unavailable");
    },
    set: () => undefined,
  });
}
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
  history.replaceState(null, "", "/overview?demo=1&tour=off");
  localStorage.setItem("ovpt_theme", "dark");
});

afterEach(() => {
  cleanup();
  if (initialCookie) Object.defineProperty(document, "cookie", initialCookie);
  else Reflect.deleteProperty(document, "cookie");
  if (initialTheme === null) localStorage.removeItem("ovpt_theme");
  else localStorage.setItem("ovpt_theme", initialTheme);
  for (const [key, value] of [
    ["theme", initialRoot.theme],
    ["themePreference", initialRoot.preference],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(document.documentElement.dataset, key);
    else document.documentElement.dataset[key] = value;
  }
  history.replaceState(null, "", initialURL);
  vi.unstubAllGlobals();
});

async function boot(expected: string) {
  render(
    <I18nProvider>
      <ToastProvider>
        <App demoMode />
      </ToastProvider>
    </I18nProvider>,
  );
  expect(await screen.findByTestId("demo-mode-banner")).toBeInTheDocument();
  expect(screen.getByTestId("shell-nav-tab-workflows")).toBeVisible();
  expect(document.documentElement.dataset.theme).toBe(expected);
}
it("B01 · Le choix local s’applique sans préférence partagée", async () => {
  available("");
  await boot("dark");
});
it("B02 · Un choix partagé valide prime sur le choix local", async () => {
  available("ovpt_theme=light");
  await boot("light");
});
it("B03 · Une préférence partagée inconnue conserve le choix local", async () => {
  available("ovpt_theme=previous");
  await boot("dark");
});
it("B04 · Le lecteur TS peut récupérer le choix local après une erreur de lecture partagée", () => {
  unavailable();
  expect(readThemePreference()).toBe("dark");
});
it("B05 · Une préférence partagée illisible laisse démarrer la navigation", async () => {
  unavailable();
  await boot("dark");
});
