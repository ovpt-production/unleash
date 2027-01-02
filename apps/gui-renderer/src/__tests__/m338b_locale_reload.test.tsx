// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { ToastProvider } from "../components/ui/ToastProvider";
import { I18nProvider, resetLocaleForTests } from "../i18n";

beforeEach(() => {
  resetLocaleForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.cookie = "ovpt_locale=; Path=/; Max-Age=0";
  const results: Record<string, unknown> = {
    GetDaemonStatus: { mode: "ready" },
    ListProjects: [],
    ListWorkspaces: { items: [] },
    ListAgents: [],
    GetOverview: { mode: "ready", projects_count: 0 },
    ListProviderProfiles: { profiles: [], next_after_profile_id: null },
    GetHealth: { status: "healthy", mode: "ready", dead_letter_count: 0 },
    ReadGuardHealth: { guard_mode: "broker_only", health_status: "healthy" },
    InspectRecovery: { items: [] },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/auth/status"))
        return Promise.resolve(
          Response.json({
            auth_mode: "oidc",
            authenticated: true,
            read_only: true,
            actor_label: "viewer",
            csrf_token: null,
            remote_mode: true,
            capabilities: { secret_write_only: false, remote_oauth: false },
          }),
        );
      if (url.includes("/events"))
        return Promise.resolve(
          new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } }),
        );
      const key = url.split("/").at(-1) ?? "";
      return Promise.resolve(
        Response.json({
          request_id: "local",
          watermark: null,
          result: results[key] ?? { items: [] },
        }),
      );
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const mount = () =>
  render(
    <I18nProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </I18nProvider>,
  );
const nav = "shell-nav-tab-workflows";
const runs = "workflows-subnav-views-item-runs";
const lang = () => document.documentElement.lang;
it.each(["query", "selector", "direct"] as const)(
  "B028 / reader opens Runs in English then reloads (%s)",
  async (entry) => {
    const original =
      entry === "query" ? "/?lang=en" : entry === "direct" ? "/workflows?lang=en" : "/";
    window.history.replaceState(null, "", original);
    const h = mount();
    const workflows = await screen.findByTestId(nav);
    await waitFor(() => {
      expect(document.querySelector('[data-readonly-session="true"]')).not.toBeNull();
    });
    if (entry === "selector") {
      fireEvent.click(screen.getByTestId("topbar-language-selector-trigger"));
      fireEvent.click(screen.getByTestId("topbar-language-selector-option-en"));
    }
    expect(lang()).toBe("en");
    const stages = [["initial", window.location.pathname + window.location.search, lang()]];
    if (entry !== "direct") fireEvent.click(workflows);
    await screen.findByTestId(runs);
    stages.push(["workflows", window.location.pathname + window.location.search, lang()]);
    fireEvent.click(screen.getByTestId(runs));
    stages.push(["runs", window.location.pathname + window.location.search, lang()]);
    expect(lang()).toBe("en");
    // Reset only the in-memory locale state, preserving the URL and browser preferences.
    h.unmount();
    resetLocaleForTests();
    mount();
    await screen.findByTestId(runs);
    stages.push(["reload", window.location.pathname + window.location.search, lang()]);
    console.info("locale path", JSON.stringify(stages));
    expect(lang()).toBe("en");
  },
);
