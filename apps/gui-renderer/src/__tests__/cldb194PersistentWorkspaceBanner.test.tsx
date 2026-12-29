// SPDX-License-Identifier: Apache-2.0

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import type { PersistentWorkspaceStatus } from "../ipc/webBridge";

afterEach(() => {
  cleanup();
});

function makeWorkspace(overrides?: Partial<PersistentWorkspaceStatus>): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-0042-0042-004200420042",
    tenant_id: "22223333-4444-5555-6666-777788889999",
    label: "Atelier C14",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: false,
    model_profile_id: "sovereign-c14-mistral",
    allow_local_api_keys: false,
    ...overrides,
  };
}

describe("CLDB-194 — Indicateur bandeau C14 sans jeton d’atelier", () => {
  it("affiche Modèle non raccordé lorsque c14_relay_configured vaut false", () => {
    render(
      <PersistentWorkspaceBanner
        workspace={makeWorkspace({ c14_relay_configured: false })}
        connected={true}
        guardHealthStatus="healthy"
      />,
    );

    const pill = screen.getByTestId("persistent-workspace-c14-pill");
    expect(pill.textContent).toContain("Modèle non raccordé");
    expect(pill.getAttribute("title")).not.toContain("C14");
    expect(pill.getAttribute("title")).toContain("Modèle non raccordé");
    expect(pill.className).not.toContain("persistent-workspace-pill-ok");
  });

  it("affiche Modèles entreprise actifs lorsque le relais C14 est raccordé avec jeton", () => {
    render(
      <PersistentWorkspaceBanner
        workspace={makeWorkspace({ c14_relay_configured: true })}
        connected={true}
        guardHealthStatus="healthy"
        modelsCatalogStatus="available"
      />,
    );

    const pill = screen.getByTestId("persistent-workspace-c14-pill");
    expect(pill.textContent).toContain("Modèles entreprise actifs");
    expect(pill.getAttribute("title")).toContain("sovereign-c14-mistral");
    expect(pill.className).toContain("persistent-workspace-pill-ok");
  });
});
