// SPDX-License-Identifier: Apache-2.0
// Un seul document monté. Les préférences sont choisies par le contrôle réel de l'application.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { I18nProvider } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import {
  readThemePreference,
  writeThemePreference,
  type ThemePreference,
} from "../ipc/uiPreferences";

const initialURL = location.href;
const data = document.documentElement.dataset;
const start = { theme: data.theme, themePreference: data.themePreference };
const control = "display-settings-select-theme-de-l-interface";
const scheme = "(prefers-color-scheme: dark)";

function installOS(dark: boolean) {
  const events = new EventTarget();
  const mq = Object.assign(events, {
    matches: dark,
    media: scheme,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
  });
  const original = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (query: string) => (query === scheme ? mq : original(query)));
  return async (next: boolean) => {
    await act(async () => {
      mq.matches = next;
      events.dispatchEvent(Object.assign(new Event("change"), { matches: next, media: scheme }));
      await Promise.resolve();
    });
    await settle();
  };
}

async function settle() {
  // Inclut la réaction de MutationObserver, après mise à jour des attributs HTML.
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/settings/system/accessibility?demo=1&tour=off");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", initialURL);
  localStorage.clear();
  sessionStorage.clear();
  document.cookie = "ovpt_theme=; Max-Age=0; Path=/";
  for (const [k, v] of Object.entries(start)) {
    if (v === undefined) Reflect.deleteProperty(data, k);
    else data[k] = v;
  }
});

async function boot(preference: ThemePreference, dark: boolean) {
  const change = installOS(dark);
  writeThemePreference(preference);
  render(
    <I18nProvider>
      <ToastProvider>
        <App demoMode />
      </ToastProvider>
    </I18nProvider>,
  );
  const select = await screen.findByTestId(control);
  await settle();
  expect(select.tagName).toBe("SELECT");
  expect(select).toHaveValue(preference);
  return { select, change };
}
function snapshot() {
  return [data.theme, data.themePreference, readThemePreference()];
}

it("TH01 · Le choix explicite Sombre ignore le changement de contraste de l’OS", async () => {
  const { select, change } = await boot("light", false);
  fireEvent.change(select, { target: { value: "dark" } });
  await settle();
  expect(snapshot()).toEqual(["dark", "dark", "dark"]);
  await change(true);
  await change(false);
  expect(select).toHaveValue("dark");
  expect(snapshot()).toEqual(["dark", "dark", "dark"]);
});
it("TH02 · Le mode Système choisi dans les réglages suit les deux bascules de l’OS", async () => {
  const { select, change } = await boot("dark", false);
  fireEvent.change(select, { target: { value: "system" } });
  await settle();
  expect(select).toHaveValue("system");
  const values = [snapshot()];
  await change(true);
  values.push(snapshot());
  await change(false);
  values.push(snapshot());
  expect(select).toHaveValue("system");
  expect(values, JSON.stringify(values)).toEqual([
    ["light", "system", "system"],
    ["dark", "system", "system"],
    ["light", "system", "system"],
  ]);
});
it("TH03 · Une préférence Système relue au démarrage continue à suivre le deuxième changement", async () => {
  const { select, change } = await boot("system", false);
  const values = [snapshot()];
  await change(true);
  values.push(snapshot());
  await change(false);
  values.push(snapshot());
  expect(select).toHaveValue("system");
  expect(values, JSON.stringify(values)).toEqual([
    ["light", "system", "system"],
    ["dark", "system", "system"],
    ["light", "system", "system"],
  ]);
});
it("TH04 · Après Système, le choix explicite Clair remplace bien la préférence précédente", async () => {
  const { select, change } = await boot("system", true);
  expect(data.theme).toBe("dark");
  fireEvent.change(select, { target: { value: "light" } });
  await settle();
  await change(false);
  await change(true);
  expect(snapshot()).toEqual(["light", "light", "light"]);
});
