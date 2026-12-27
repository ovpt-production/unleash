// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000301";
const PROJECT_ID = "00000000-0000-4000-8000-000000000101";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000001",
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function okReceipt(command_id: string, aggregate_id: string, new_revision: number): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000999",
    command_id,
    aggregate_id,
    accepted_at: "2026-12-02T12:00:00Z",
    new_revision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: STREAM_ID, sequence: 11 },
    result_ref: null,
  };
}

describe("CLDB-456 default minimal OAuth scopes in GUI", () => {
  it("cldb_456_gui_sends_minimal_default_oauth_scope_when_none_selected", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atlas", revision: 1 }]),
        ListConnectorAccounts: okQuery({ accounts: [], next_cursor: null }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        GetAccountConnection: okQuery({ state: "user_action_required" }),
      },
      commands: {
        ConnectAccount: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} projectName="Atlas" />);
    const accountsRegion = await screen.findByRole("region", { name: /Comptes documentaires/i });
    await user.click(
      within(accountsRegion).getByText("Ajouter un compte", { selector: "summary" }),
    );
    await user.click(within(accountsRegion).getByRole("button", { name: "Connecter le compte" }));
    await waitFor(() => {
      expect(transport.commands("ConnectAccount")).toHaveLength(1);
    });
    expect(
      transport.commands("ConnectAccount")[0]?.request.payload,
      "CLDB-456: ConnectorSetup doit envoyer le scope minimal par défaut pour Google Drive",
    ).toMatchObject({
      provider: "google_drive",
      auth_mode: "oauth_pkce",
      requested_scopes: ["drive.readonly"],
    });

    // OneDrive envoie Files.Read ; Notion en mode oauth_pkce ne doit pas recevoir drive.readonly.
    await user.click(screen.getByRole("combobox", { name: "Fournisseur documentaire" }));
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "OneDrive" }));
    await user.click(within(accountsRegion).getByRole("button", { name: "Connecter le compte" }));
    await waitFor(() => {
      expect(transport.commands("ConnectAccount")).toHaveLength(2);
    });
    expect(transport.commands("ConnectAccount")[1]?.request.payload).toMatchObject({
      provider: "onedrive",
      auth_mode: "oauth_pkce",
      requested_scopes: ["Files.Read"],
    });

    await user.click(screen.getByRole("combobox", { name: "Fournisseur documentaire" }));
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Notion" }));
    await user.click(screen.getByRole("combobox", { name: "Connexion Notion" }));
    await user.keyboard("{ArrowDown}");
    await user.click(
      await screen.findByRole("option", { name: /Autoriser dans le navigateur/i }),
    );
    await user.click(within(accountsRegion).getByRole("button", { name: "Connecter le compte" }));
    await waitFor(() => {
      expect(transport.commands("ConnectAccount")).toHaveLength(3);
    });
    expect(
      transport.commands("ConnectAccount")[2]?.request.payload.requested_scopes,
      "CLDB-456: Notion OAuth ne doit pas recevoir le scope Google drive.readonly",
    ).toBeUndefined();
  });
});
