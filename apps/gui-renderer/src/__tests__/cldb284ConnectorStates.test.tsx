// SPDX-License-Identifier: Apache-2.0

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_ID = "00000000-0000-4000-8000-000000000100";

function okQuery(result: unknown) {
  return { request_id: "00000000-0000-4000-8000-000000000001", result };
}

function okReceipt(input: GuiCommandInput): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000099",
    command_id: input.command_id,
    accepted_at: "2026-12-25T20:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: 1,
    operation_id: null,
    state: "accepted",
    event_cursor: { stream_id: "test-stream", sequence: 1 },
    result_ref: null,
  };
}

describe("CLDB-284 ConnectorsSpace aligné sur ConnectorAccountState, AccountConnectionState et motif d’échec", () => {
  it("cldb_284_affiche_libelles_specifiques_pour_tous_les_etats_compte_du_contrat", async () => {
    const accountStates = [
      "active",
      "auth_required",
      "access_revoked",
      "access_unverified",
      "identity_mismatch",
      "disconnected",
    ];
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery(
          accountStates.map((status, idx) => ({
            account_id: `00000000-0000-4000-8000-00000000020${String(idx + 1)}`,
            provider: "google_drive",
            status,
            scope: "drive.readonly",
          })),
        ),
        GetSecretReferenceStatus: okQuery({ references: [] }),
        ListAssignments: okQuery([]),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} />);
    const accountsRegion = screen.getByRole("region", { name: "Comptes documentaires connectés" });
    expect(await within(accountsRegion).findByText("Accès révoqué")).toBeVisible();
    expect(within(accountsRegion).getByText("Identité divergente")).toBeVisible();
    expect(within(accountsRegion).queryByText("État non renseigné")).toBeNull();
  });

  it("cldb_284_affiche_cancelled_expired_et_failure_reason_code_avec_remediation", async () => {
    const user = userEvent.setup();
    const responses: Array<Record<string, unknown>> = [
      { state: "cancelled" },
      { state: "expired" },
      {
        state: "failed",
        failure_reason_code: "OAUTH_STATE_EXPIRED",
        remediation: { message: "Relancez l’autorisation depuis le navigateur." },
      },
    ];
    let step = 0;
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery([]),
        GetSecretReferenceStatus: okQuery({ references: [] }),
        ListAssignments: okQuery([]),
        GetAccountConnection: () => okQuery(responses[Math.min(step, responses.length - 1)]),
      },
      commands: {
        ConnectAccount: okReceipt,
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} />);
    await user.click(screen.getByText("Ajouter un compte", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Connecter le compte" }));

    const connSection = await screen.findByRole("region", { name: "Connexion en cours" });
    expect(await within(connSection).findByText("Annulé")).toBeVisible();
    expect(within(connSection).queryByText("État non renseigné")).toBeNull();

    step = 1;
    await user.click(screen.getByRole("button", { name: "Actualiser les comptes" }));
    expect(await within(connSection).findByText("Expiré")).toBeVisible();
    expect(within(connSection).queryByText("État non renseigné")).toBeNull();

    step = 2;
    await user.click(screen.getByRole("button", { name: "Actualiser les comptes" }));
    expect(await within(connSection).findByText("Échec")).toBeVisible();
    expect(await within(connSection).findByText(/OAUTH_STATE_EXPIRED/)).toBeVisible();
    expect(within(connSection).getByText(/Relancez l’autorisation/i)).toBeVisible();
  });
});
