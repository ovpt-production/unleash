// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { FixtureTransport } from "../test/fixtureTransport";

const APPROVAL_ACTION_ID = "22222222-2222-4222-8222-222222222222";
const TARGET_SUBJECT_ID = "33333333-3333-4333-8333-333333333333";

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
    result_ref: `subject:agent:${input.aggregate_id}`,
  };
}

describe("CLDB-283 GuardSettings SuspendSubject conforme au contrat daemon", () => {
  it("cldb_283_envoie_subject_kind_subject_id_et_revision_0_sans_lister_actions_approbation", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({
          mode: "ready",
          authority_generation: "00000000-0000-4000-8000-000000000010",
        }),
        ListProjects: okQuery([]),
        ReadGuardHealth: okQuery({ guard_mode: "ai_guard_required", health_status: "healthy" }),
        ReadPolicySummary: okQuery({
          global_policy: { revision: 1, isolation_mode: "standard" },
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        InspectRecovery: okQuery({
          items: [
            {
              action_id: APPROVAL_ACTION_ID,
              state: "approval_required",
              classification: "external_effect",
              reason: "Action en attente non-sujet",
              revision: 1,
            },
          ],
        }),
        GetSecretReferenceStatus: okQuery({ references: [] }),
      },
      commands: {
        SuspendSubject: okReceipt,
      },
    });

    render(<GuardSettings transport={transport} />);
    await user.click(screen.getByText(/Suspension d’un sujet/i));

    expect(screen.queryByPlaceholderText(/Rechercher une action en attente/i)).toBeNull();

    const kindSelect = screen.getByLabelText(/Type de sujet/i);
    await user.selectOptions(kindSelect, "provider_account");

    const idInput = screen.getByLabelText(/Identifiant du sujet/i);
    fireEvent.change(idInput, { target: { value: TARGET_SUBJECT_ID } });

    const reasonInput = screen.getByLabelText(/Motif de suspension/i);
    fireEvent.change(reasonInput, { target: { value: "Incident clé compromise" } });

    await user.click(screen.getByRole("button", { name: /Suspendre le sujet/i }));
    const confirmDialog = await screen.findByTestId("guard-suspend-confirm-dialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: /Confirmer la suspension globale/i }),
    );
    await waitFor(() => {
      expect(transport.commands("SuspendSubject")).toHaveLength(1);
    });

    const req = transport.commands("SuspendSubject")[0]?.request;
    expect(req?.aggregate_id).toBe(TARGET_SUBJECT_ID);
    expect(req?.expected_revision).toBe(0);
    expect(req?.payload).toEqual({
      subject_kind: "provider_account",
      subject_id: TARGET_SUBJECT_ID,
      scope_kind: "global",
      scope_id: "global",
      reason: "Incident clé compromise",
    });
  });
});
