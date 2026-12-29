// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput, NativeSecretImportSpec } from "../ipc/types";
import { SettingsSpace } from "../spaces/SettingsSpace";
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
    result_ref: `secret_import_session:${input.aggregate_id}`,
  };
}

describe("CLDB-282 NativeSecretsSettings enregistre exactement outcome.secret_ref_id sans préfixe os-secret:", () => {
  it("cldb_282_opaque_secret_ref_correspond_a_entree_keyring_sans_prefixe", async () => {
    const user = userEvent.setup();
    const storedKeys: string[] = [];
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({
          mode: "ready",
          authority_generation: "00000000-0000-4000-8000-000000000010",
        }),
        ListProjects: okQuery([]),
        ReadSettings: okQuery({}),
        GetSecretReferenceStatus: okQuery({ references: [] }),
        ReadGuardHealth: okQuery({ status: "ok" }),
        ReadPolicySummary: okQuery({ guard_mode: "broker_only", transport: "none", revision: 1 }),
        InspectRecovery: okQuery({ items: [] }),
      },
      commands: {
        BeginSecretImport: okReceipt,
        SetSecretReference: okReceipt,
      },
    });
    const transportWithNative = Object.assign(transport, {
      completeNativeSecretImport: vi.fn((spec: NativeSecretImportSpec) => {
        storedKeys.push(spec.secret_ref_id);
        return Promise.resolve({
          import_session_id: spec.import_session_id,
          secret_ref_id: spec.secret_ref_id,
          state: "completed" as const,
          byte_length_accepted: 24,
        });
      }),
    });

    render(<SettingsSpace transport={transportWithNative} initialSubView="secrets" />);
    await user.click(screen.getByRole("button", { name: "Importer un secret" }));

    await waitFor(() => {
      expect(transport.commands("SetSecretReference")).toHaveLength(1);
    });
    const sentPayload = transport.commands("SetSecretReference")[0]?.request.payload as {
      opaque_secret_ref?: string;
      secret_ref_id?: string;
    };
    expect(storedKeys).toHaveLength(1);
    expect(sentPayload.opaque_secret_ref).toBe(storedKeys[0]);
    expect(sentPayload.opaque_secret_ref).not.toMatch(/^os-secret:/);
  });
});
