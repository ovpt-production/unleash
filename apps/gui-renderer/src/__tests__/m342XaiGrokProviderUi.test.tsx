// SPDX-License-Identifier: Apache-2.0

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { PROVIDER_WIZARD_PRESETS, findPresetByIdOrKind } from "../components/ui/modelCatalog";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { setActiveLocale } from "../i18n";
import { PROVIDER_LABELS } from "../ipc/providerProfileViews";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import { FixtureTransport } from "../test/fixtureTransport";

const CURRENT_XAI_MODELS = [
  "grok-4.20-non-reasoning",
  "grok-4.3",
  "grok-4.5",
  "grok-4.6",
  "grok-4.7",
] as const;

const RETIRED_XAI_MODELS = [
  "grok-4-fast-non-reasoning",
  "grok-4.1-fast-non-reasoning",
  "grok-2",
  "grok-3",
] as const;

afterEach(() => {
  cleanup();
  setActiveLocale("fr", { persist: false });
});

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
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

describe("M342 — xAI (Grok) wizard, formulaire, modèles courants et i18n", () => {
  it("expose le preset xAI, les modèles courants, zéro slug retiré, FR et EN", () => {
    const preset = findPresetByIdOrKind("xai");
    expect(preset).toBeDefined();
    expect(preset?.providerKind).toBe("xai");
    expect(preset?.name).toBe("xAI (Grok)");
    expect(preset?.defaultEndpoint).toBe("https://api.x.ai/v1");
    expect(preset?.dialect).toBe("openai_chat_completions");
    expect(preset?.defaultPlacement).toBe("external_cloud");
    expect(preset?.models.map((model) => model.id)).toEqual([...CURRENT_XAI_MODELS]);
    expect(preset?.models[0]?.id).toBe("grok-4.20-non-reasoning");
    for (const retired of RETIRED_XAI_MODELS) {
      expect(preset?.models.some((model) => model.id === retired)).toBe(false);
      expect(
        PROVIDER_WIZARD_PRESETS.some((entry) => entry.models.some((model) => model.id === retired)),
      ).toBe(false);
    }
    expect(preset?.models.every((model) => (model.inputUsdPerMillion ?? 0) > 0)).toBe(true);

    setActiveLocale("fr", { persist: false });
    expect(PROVIDER_LABELS.get("xai")).toBe("xAI (Grok)");
    expect(findPresetByIdOrKind("xai")?.subtitle).toMatch(/xAI Grok/);

    setActiveLocale("en", { persist: false });
    expect(PROVIDER_LABELS.get("xai")).toBe("xAI (Grok)");
    expect(findPresetByIdOrKind("xai")?.subtitle).toMatch(/xAI Grok/);
  });

  it("sélectionne xAI dans l’assistant et le formulaire Cloud, modèles suggérés courants", async () => {
    const user = userEvent.setup();
    const transport = Object.assign(new FixtureTransport({}), {
      completeNativeSecretImport: vi.fn(() =>
        Promise.resolve({
          state: "completed" as const,
          secret_ref_id: "sec-xai",
          import_session_id: "imp-xai",
          byte_length_accepted: 32,
        }),
      ),
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          onSaved={vi.fn()}
          transport={transport}
          scope={null}
        />
      </RuntimeContext.Provider>,
    );

    const wizard = screen.getByTestId("provider-wizard-modal");
    await user.click(within(wizard).getByTestId("provider-preset-xai"));
    expect(within(wizard).getByTestId("provider-preset-xai")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(within(wizard).getAllByText("xAI (Grok)").length).toBeGreaterThan(0);

    cleanup();

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <CloudProviderProfileForm
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
      </RuntimeContext.Provider>,
    );

    await user.selectOptions(screen.getByLabelText("Fournisseur"), "xai");
    expect(screen.getByLabelText("Adresse du serveur (HTTPS)")).toHaveValue("https://api.x.ai/v1");
    for (const model of CURRENT_XAI_MODELS) {
      expect(screen.getByRole("button", { name: model })).toBeVisible();
    }
    for (const retired of RETIRED_XAI_MODELS) {
      expect(screen.queryByRole("button", { name: retired })).toBeNull();
    }
  });

  it("masque xAI en mode Airgap / local_only (PlacementClass external_cloud)", () => {
    const transport = Object.assign(new FixtureTransport({}), {
      completeNativeSecretImport: vi.fn(() =>
        Promise.resolve({
          state: "completed" as const,
          secret_ref_id: "sec-xai",
          import_session_id: "imp-xai",
          byte_length_accepted: 32,
        }),
      ),
    });

    render(
      <RuntimeContext.Provider value={makeRuntime({ localOnlyEnforced: true })}>
        <CloudProviderProfileForm
          transport={transport}
          scope={null}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
      </RuntimeContext.Provider>,
    );
    const airgapSelect = screen.getByLabelText<HTMLSelectElement>("Fournisseur");
    const airgapOptions = Array.from(airgapSelect.options).map((option) => option.value);
    expect(airgapOptions).not.toContain("xai");
    expect(airgapOptions).not.toContain("openai");
  });
});
