// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, NativeSecretImportSpec } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

function okQuery(result: unknown) {
  return { request_id: "00000000-0000-4000-8000-000000000001", result };
}

function okReceipt(input: GuiCommandInput, newRev?: number): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000099",
    command_id: input.command_id,
    accepted_at: "2026-12-25T20:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: newRev ?? input.expected_revision + 1,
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

function makeStatefulCloudTransport(liveModels: readonly { name: string }[]) {
  let lastProbeId = "00000000-0000-4000-8000-000000000777";
  const secretRevisions = new Map<string, number>();
  const profileRevisions = new Map<string, number>();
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
      BeginSecretImport: (input) => okReceipt(input),
      SetSecretReference: (input) => {
        const cur = secretRevisions.get(input.aggregate_id) ?? 0;
        if (input.expected_revision !== cur) {
          return Promise.reject(
            Object.assign(
              new Error(
                `Conflit de révision : courante ${String(cur)}, attendue ${String(input.expected_revision)}`,
              ),
              { code: "RevisionConflict" },
            ),
          );
        }
        const next = cur + 1;
        secretRevisions.set(input.aggregate_id, next);
        return okReceipt(input, next);
      },
      SetProviderProfile: (input) => {
        const cur = profileRevisions.get(input.aggregate_id) ?? 0;
        if (input.expected_revision !== cur) {
          return Promise.reject(
            Object.assign(
              new Error(
                `Conflit de révision profil : courante ${String(cur)}, attendue ${String(input.expected_revision)}`,
              ),
              { code: "RevisionConflict" },
            ),
          );
        }
        const next = cur + 1;
        profileRevisions.set(input.aggregate_id, next);
        return okReceipt(input, next);
      },
      SetPolicy: (input) => okReceipt(input),
      TestProviderProfile: (input) => {
        lastProbeId = input.aggregate_id;
        return okReceipt(input);
      },
    },
  });
  const completeMock = vi.fn((spec: NativeSecretImportSpec) =>
    Promise.resolve({
      import_session_id: spec.import_session_id,
      secret_ref_id: spec.secret_ref_id,
      state: "completed" as const,
      byte_length_accepted: 32,
    }),
  );
  return {
    transport: Object.assign(transport, { completeNativeSecretImport: completeMock }),
    completeMock,
  };
}

describe("CLDB-285 ProviderSetupWizard détection puis enregistrement sans double clé ni RevisionConflict", () => {
  it("cldb_285_detecter_puis_enregistrer_nouveau_modele_sans_seconde_saisie_cle", async () => {
    const user = userEvent.setup();
    const { transport, completeMock } = makeStatefulCloudTransport([{ name: "gpt-5.4" }]);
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

    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledOnce();
    });

    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(transport.commands("SetSecretReference")).toHaveLength(1);
    const profiles = transport.commands("SetProviderProfile");
    expect(profiles).toHaveLength(2);
    expect(profiles[1]?.request.expected_revision).toBe(1);
    expect((profiles[1]?.request.payload as { model?: string }).model).toBe("gpt-5.4");
  });

  it("cldb_285_signature_stable_evite_reecriture_quand_modele_detecte_est_identique", async () => {
    const user = userEvent.setup();
    const { transport, completeMock } = makeStatefulCloudTransport([{ name: "gpt-6.1-sol" }]);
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

    await new Promise((resolve) => window.setTimeout(resolve, 15));
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledOnce();
    });

    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(transport.commands("SetSecretReference")).toHaveLength(1);
    expect(transport.commands("SetProviderProfile")).toHaveLength(1);
  });

  it("cldb_285_refus_SetSecretReference_ne_memorise_pas_le_secret_et_n_envoie_pas_SetProviderProfile", async () => {
    const user = userEvent.setup();
    let rejectFirst = true;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({
          mode: "ready",
          owner_uid: 1000,
          authority_generation: "00000000-0000-4000-8000-000000000010",
        }),
        ReadPolicySummary: okQuery({ global_policy: { revision: 2 }, provider_probe_mandates: [] }),
      },
      commands: {
        BeginSecretImport: (input) => okReceipt(input),
        SetSecretReference: (input) => {
          if (rejectFirst) {
            rejectFirst = false;
            return { ...okReceipt(input, 0), state: "rejected" as const };
          }
          return okReceipt(input, 1);
        },
        SetProviderProfile: (input) => okReceipt(input, 1),
      },
    });
    const completeMock = vi.fn((spec: NativeSecretImportSpec) =>
      Promise.resolve({
        import_session_id: spec.import_session_id,
        secret_ref_id: spec.secret_ref_id,
        state: "completed" as const,
        byte_length_accepted: 32,
      }),
    );
    const onSaved = vi.fn();

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProviderSetupWizard
          isOpen
          onClose={vi.fn()}
          onSaved={onSaved}
          transport={Object.assign(transport, { completeNativeSecretImport: completeMock })}
          scope={null}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("provider-preset-openai"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-next"));
    await user.click(screen.getByTestId("provider-wizard-save"));

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(transport.commands("SetProviderProfile")).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();

    // Retry must re-import secret at expected_revision=0 (cache not poisoned) and then save profile
    await user.click(screen.getByTestId("provider-wizard-save"));
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledOnce();
    });
    expect(completeMock).toHaveBeenCalledTimes(2);
    expect(transport.commands("SetSecretReference")[1]?.request.expected_revision).toBe(0);
    expect(transport.commands("SetProviderProfile")).toHaveLength(1);
  });
});
