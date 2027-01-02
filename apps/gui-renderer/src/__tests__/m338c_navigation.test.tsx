// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { I18nProvider, resetLocaleForTests } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import { formatUnleashPageTitle, parseUnleashRoute } from "../ipc/router";
import { destinations } from "../components/ShellNavigation";
import { isTourCompleted } from "../components/tour/tour-types";

const context = (reader: boolean) => {
  const results: Record<string, unknown> = {
    GetDaemonStatus: { mode: "ready" },
    ListProjects: [],
    ListWorkspaces: { items: [] },
    ListAgents: [],
    ListConversations: { items: [] },
    GetOverview: { mode: "ready", projects_count: 0 },
    ListProviderProfiles: { profiles: [], next_after_profile_id: null },
    GetHealth: { status: "healthy", mode: "ready", dead_letter_count: 0 },
    ReadGuardHealth: { guard_mode: "broker_only", health_status: "healthy" },
    InspectRecovery: { items: [] },
  };
  const operations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/command/")) operations.push(url);
      if (url.endsWith("/auth/status"))
        return Promise.resolve(
          Response.json({
            auth_mode: "oidc",
            authenticated: true,
            read_only: reader,
            actor_label: reader ? "viewer" : "author",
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
  return operations;
};
const mount = () =>
  render(
    <I18nProvider>
      <ToastProvider>
        <App />
      </ToastProvider>
    </I18nProvider>,
  );
const enter = async (path: string, viewer: boolean) => {
  const issued = context(viewer);
  window.history.replaceState(null, "", path);
  const h = mount();
  await screen.findByTestId("topbar-header");
  if (viewer)
    await waitFor(() => {
      expect(document.querySelector('[data-readonly-session="true"]')).not.toBeNull();
    });
  return { h, issued };
};
beforeEach(() => {
  resetLocaleForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.cookie = "ovpt_locale=; Path=/; Max-Age=0";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const click = async (key: string) => {
  const button = await screen.findByTestId(key);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
};
for (const id of destinations.filter((d) => d !== "automations")) {
  it(
    "Rail " + id + " / reader selects the panel and can go back without any mutation",
    async () => {
      const initial = id === "overview" ? "chat" : "overview";
      const { issued } = await enter("/" + initial, true);
      const button = "shell-nav-tab-" + id;
      if (!screen.queryByTestId(button)) await click("nav-advanced-toggle");
      await click(button);
      expect(parseUnleashRoute().destination).toBe(id);
      expect(screen.getByTestId(button)).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("space-panel-" + id).hidden).toBe(false);
      expect(screen.getByTestId("space-panel-" + initial).hidden).toBe(true);
      act(() => {
        window.history.replaceState(null, "", "/" + initial);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(screen.getByTestId("space-panel-" + initial).hidden).toBe(false);
      expect(issued).toEqual([]);
    },
  );
}
it.each(["skills", "settings", "activity", "reports"] as const)(
  "C009 / browser title is localized without leaving %s",
  async (destination) => {
    await enter("/" + destination, true);
    expect(document.title).toBe(formatUnleashPageTitle(destination));
    const initial = document.title;
    await click("topbar-language-selector-trigger");
    await click("topbar-language-selector-option-en");
    expect(document.documentElement.lang).toBe("en");
    const expected = formatUnleashPageTitle(destination);
    expect(expected).not.toEqual(initial);
    expect(document.title).toBe(expected);
  },
);
it("C010 / generated automation URL reopens the same build mode", async () => {
  const { h } = await enter("/workflows", false);
  await click("workflows-subnav-views-item-drafts");
  await click("workflow-mode-automations");
  expect(screen.getByTestId("workflow-mode-automations")).toHaveAttribute("aria-pressed", "true");
  const address = window.location.pathname + window.location.search;
  console.info("automations before reload", address);
  h.unmount();
  resetLocaleForTests();
  mount();
  const mode = await screen.findByTestId("workflow-mode-automations");
  await act(async () => {
    await Promise.resolve();
  });
  console.info("automations after reload", window.location.pathname + window.location.search);
  expect(mode).toHaveAttribute("aria-pressed", "true");
});
it.each([true, false])(
  "Tour / manual traversal, previous step, finish and relaunch in reader=%s",
  async (reader) => {
    const { issued } = await enter("/chat", reader);
    await click("topbar-tour-trigger");
    const step = () => screen.getByTestId("ovpt-tour-popover").getAttribute("data-step-id");
    expect(step()).toBe("welcome");
    await click("ovpt-tour-next");
    expect(step()).toBe("context-selector");
    await click("ovpt-tour-prev");
    expect(step()).toBe("welcome");
    const expected = [
      "welcome",
      "context-selector",
      ...(reader ? [] : ["chat-composer"]),
      "skills-studio",
      "workspaces-git",
      ...(reader ? [] : ["workflows-automation"]),
      "activity-and-health",
    ];
    const observed = [];
    for (const current of expected) {
      observed.push(step());
      expect(step()).toBe(current);
      await click("ovpt-tour-next");
    }
    expect(observed).toHaveLength(reader ? 5 : 7);
    expect(isTourCompleted("unleash")).toBe(true);
    expect(screen.queryByTestId("ovpt-tour-popover")).toBeNull();
    await click("topbar-tour-trigger");
    expect(step()).toBe("welcome");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("ovpt-tour-popover")).toBeNull();
    expect(issued).toEqual([]);
  },
);
