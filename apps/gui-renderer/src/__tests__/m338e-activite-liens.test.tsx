// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const el = (s: string) => screen.getByTestId(s);
const has = (s: string) => screen.queryByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

async function follow(s: string) {
  const link = await key(s);
  let destination = "";
  link.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      destination = (event.currentTarget as HTMLAnchorElement).href;
    },
    { once: true },
  );
  fireEvent.click(link);
  expect(destination).toBeTruthy();
  return new URL(destination);
}
const home = "https://ai-guard.demo.ovpt.test";
const workspace = {
  workspace_id: "ws-arts",
  tenant_id: "t-arts",
  label: "Atelier",
  return_url: home + "/workspaces/ws-arts",
  guardport_mode: "broker_only" as const,
  c14_relay_configured: true,
  model_profile_id: "profil-1",
  allow_local_api_keys: false,
  data_workspace_slug: "arts",
  workspace_dir: "/workspace/arts",
};
const P = "persistent-workspace-";
const show = (connected: boolean) => {
  history.replaceState(null, "", "/chat?mission=" + id(6));
  return render(<PersistentWorkspaceBanner workspace={workspace} connected={connected} />);
};
function target(url: URL) {
  expect(url.origin).toBe(home);
  expect(url.pathname).toBe("/workspaces");
  expect(url.searchParams.get("from")).toBe("unleash");
  expect(url.searchParams.get("ws")).toBe(workspace.workspace_id);
  expect(url.searchParams.get("inspect")).toBe(workspace.workspace_id);
  expect(url.searchParams.get("return")).toBe(location.href);
}
it("LW01 [78,80] L’insigne et le retour désignent le même espace via les deux chemins prévus", async () => {
  show(true);
  target(await follow(P + "badge"));
  expect((await follow(P + "return-link")).href).toBe(workspace.return_url);
  expect(has(P + "wake-link")).toBeNull();
});
it("LW02 [79] Le réveil garde la cible et le retour puis disparaît après reconnexion", async () => {
  const v = show(false);
  target(await follow(P + "wake-link"));
  v.rerender(<PersistentWorkspaceBanner workspace={workspace} connected />);
  expect(has(P + "wake-link")).toBeNull();
  expect(el(P + "return-link")).toBeVisible();
});
