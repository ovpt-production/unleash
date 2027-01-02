// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
vi.mock("react-dom/client", { spy: true });

it("Boot / missing root fails explicitly, then a repaired entry starts the complete renderer", async () => {
  const originalUrl = window.location.href;
  const root = document.createElement("div");
  root.id = "root";
  const previous = document.getElementById("root");
  previous?.remove();
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({})));
  vi.stubGlobal("fetch", fetchImpl);
  try {
    await expect(import("../main")).rejects.toThrow("Root element #root not found");
    vi.resetModules();
    const client = await import("react-dom/client");
    const mount = vi.mocked(client.createRoot);
    document.body.appendChild(root);
    window.history.replaceState(null, "", "/overview?demo=1&tour=off");
    await act(async () => {
      await import("../main");
    });
    expect(mount).toHaveBeenCalledOnce();
    const rendered = mount.mock.results[0];
    if (!rendered || rendered.type !== "return") throw new Error("Missing mounted root");
    try {
      expect(await screen.findByTestId("demo-mode-banner")).toBeInTheDocument();
      fireEvent.click(await screen.findByTestId("shell-nav-tab-workflows"));
      await waitFor(() => {
        expect(window.location.pathname).toBe("/workflows");
      });
      expect(new URLSearchParams(location.search).get("demo")).toBe("1");
      expect(screen.getByTestId("space-panel-workflows").hidden).toBe(false);
    } finally {
      act(() => {
        rendered.value.unmount();
      });
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    root.remove();
    if (previous) document.body.appendChild(previous);
    window.history.replaceState(null, "", originalUrl);
  }
});
