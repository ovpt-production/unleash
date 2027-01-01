// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, NativeSecretImportSpec } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

function okQuery(result: unknown) {
  return { request_id: "00000000-0000-4000-8000-000000000001", result };
}

function okReceipt(input: GuiCommandInput): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000099",
    command_id: input.command_id,
    accepted_at: "2026-12-25T20:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: input.expected_revision + 1,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: "test-stream", sequence: 1 },
    result_ref: null,
  };
}

function makeRuntime(): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    sseConnected: true,
    openProviderWizard: () => {},
    openWorkflowWizard: () => {},
    openQuickModelSwitch: () => {},
    openSecurityGuard: () => {},
    openDiffWorkspace: () => {},
    openTerminalActivity: () => {},
  };
}

function makeCloudTransport(liveModels: readonly { name: string }[] = []) {
  let lastProbeId = "00000000-0000-4000-8000-000000000777";
  const transport = new FixtureTransport({
    queries: {
      GetDaemonStatus: okQuery({
        mode: "ready",
        owner_uid: 1000,
        authority_generation: "00000000-0000-4000-8000-000000000010",
      }),
      ReadPolicySummary: okQuery({ global_policy: { revision: 2 }, provider_probe_mandates: [] }),
      GetProviderProfile: (input) => {
        const pid =
          typeof input.payload.profile_id === "string"
            ? input.payload.profile_id
            : "00000000-0000-4000-8000-000000000999";
        const ver =
          typeof input.payload.profile_version === "number" ? input.payload.profile_version : 1;
        const observedAtMs = Date.now();
        return okQuery({
          profile_id: pid,
          profile_version: ver,
          profile_version_ref: `provider-profile:${pid}:${String(ver)}`,
          provider_kind: "openai",
          placement_class: "external_cloud",
          data_locality: "approved_remote",
          endpoint: "https://api.openai.com/v1",
          model: "gpt-6.1-sol",
          auth_mode: "secret_ref",
          qualification: "qualified",
          configuration_digest: "sha256:fixture",
          configuration_receipt_id: pid,
          latest_probe_outcome: {
            probe_id: lastProbeId,
            phase: "inventory",
            state: "ended",
            outcome: "succeeded",
            observed_at_ms: observedAtMs,
          },
          observations: [
            {
              probe_id: lastProbeId,
              phase: "inventory",
              status: "inventory_observed",
              result_ref: `provider-probe:${lastProbeId}`,
              observed_at_ms: observedAtMs,
              inventory: { models: liveModels },
            },
          ],
        });
      },
    },
    commands: {
      BeginSecretImport: okReceipt,
      SetSecretReference: okReceipt,
      SetProviderProfile: okReceipt,
      SetPolicy: okReceipt,
      TestProviderProfile: (input) => {
        lastProbeId = input.aggregate_id;
        return okReceipt(input);
      },
    },
  });
  return Object.assign(transport, {
    completeNativeSecretImport: vi.fn((spec: NativeSecretImportSpec) =>
      Promise.resolve({
        import_session_id: spec.import_session_id,
        secret_ref_id: spec.secret_ref_id,
        state: "completed" as const,
        byte_length_accepted: 32,
      }),
    ),
  });
}

async function openOpenAiStep3(
  user: ReturnType<typeof userEvent.setup>,
  transport: ReturnType<typeof makeCloudTransport>,
) {
  const onSaved = vi.fn();
  render(
    <RuntimeContext.Provider value={makeRuntime()}>
      <ProviderSetupWizard
        isOpen
        onClose={vi.fn()}
        onSaved={onSaved}
        transport={transport}
        scope={null}
      />
    </RuntimeContext.Provider>,
  );
  await user.click(screen.getByTestId("provider-preset-openai"));
  await user.click(screen.getByTestId("provider-wizard-next"));
  await user.click(screen.getByTestId("provider-wizard-next"));
  expect(screen.getByTestId("provider-wizard-step-3")).toBeVisible();
  return { onSaved };
}

describe("CLDB-281 ProviderSetupWizard ne fabrique jamais de tarif user_declared", () => {
  it("cldb_281_refuse_tarifs_illisibles_et_date_passee_sans_envoyer_SetProviderProfile", async () => {
    const user = userEvent.setup();
    const transport = makeCloudTransport();
    await openOpenAiStep3(user, transport);

    await user.click(screen.getByText(/Tarifs déclarés \(obligatoires/i));
    const inputField = screen.getByLabelText(/Tarif d’entrée/i);
    const outputField = screen.getByLabelText(/Tarif de sortie/i);
    const validUntilField = screen.getByLabelText(/Valables jusqu’au/i);

    for (const invalidVal of ["15 $", "15 USD", "1 250", "15.0000001"]) {
      fireEvent.change(inputField, { target: { value: invalidVal } });
      fireEvent.change(outputField, { target: { value: "75" } });
      await user.click(screen.getByTestId("provider-wizard-save"));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(transport.commands("SetProviderProfile")).toHaveLength(0);
    }

    fireEvent.change(inputField, { target: { value: "2.5" } });
    fireEvent.change(outputField, { target: { value: "10" } });
    fireEvent.change(validUntilField, { target: { value: "2020-01-01" } });
    await user.click(screen.getByTestId("provider-wizard-save"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(transport.commands("SetProviderProfile")).toHaveLength(0);
  });

  it("cldb_281_modele_inconnu_efface_tarifs_bloque_sans_fabriquer_et_utilise_stale_policy_block", async () => {
    const user = userEvent.setup();
    const transport = makeCloudTransport();
    const { onSaved } = await openOpenAiStep3(user, transport);

    await user.click(screen.getByTestId("model-combobox-custom-toggle"));
    const customInput = screen.getByTestId("model-combobox-custom-input");
    await user.clear(customInput);
    await user.type(customInput, "gpt-hors-catalogue-99");

    // AUI-1123/AUI-1124 + CLDB-281 : champs vidés -> blocage fail-closed (0 fabrication 500k/2M)
    await user.click(screen.getByTestId("provider-wizard-save"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(transport.commands("SetProviderProfile")).toHaveLength(0);

    // Une fois des tarifs explicites saisis, stale_policy vaut strictement "block"
    const inputField = screen.getByLabelText(/Tarif d’entrée/i);
    const outputField = screen.getByLabelText(/Tarif de sortie/i);
    fireEvent.change(inputField, { target: { value: "3.5" } });
    fireEvent.change(outputField, { target: { value: "14" } });
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledOnce();
    });

    const sent = transport.commands("SetProviderProfile")[0]?.request.payload as {
      model: string;
      pricing: {
        kind: string;
        stale_policy: string;
        entry: {
          input_micros_per_million: number | null;
          output_micros_per_million: number | null;
        };
      };
    };
    expect(sent.model).toBe("gpt-hors-catalogue-99");
    expect(sent.pricing.kind).toBe("user_declared");
    expect(sent.pricing.stale_policy).toBe("block");
    expect(sent.pricing.entry.input_micros_per_million).toBe(3_500_000);
    expect(sent.pricing.entry.output_micros_per_million).toBe(14_000_000);
  });

  it("cldb_281_detection_en_direct_modele_inconnu_efface_tarif_du_modele_precedent", async () => {
    const user = userEvent.setup();
    const transport = makeCloudTransport([{ name: "gpt-detected-unlisted" }]);
    const onSaved = vi.fn();

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          onSaved={onSaved}
          transport={transport}
          scope={null}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("provider-preset-openai"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-test-detect"));
    expect(await screen.findByTestId("provider-wizard-step-3")).toBeVisible();

    const cmdsAfterDetect = transport.commands("SetProviderProfile").length;
    await user.click(screen.getByTestId("provider-wizard-save"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(transport.commands("SetProviderProfile")).toHaveLength(cmdsAfterDetect);
  });
});
