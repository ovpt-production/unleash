// SPDX-License-Identifier: Apache-2.0

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT = "00000000-0000-4000-8000-000000000615";
const STREAM = "00000000-0000-4000-8000-000000000616";
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000617";
const watermark = { stream_id: STREAM, sequence: 11 };

const result = (value: unknown): QueryResponse => ({
  request_id: STREAM,
  watermark,
  result: value,
});

const completed = (commandId: string, aggregateId: string): CommandReceipt => ({
  receipt_id: STREAM,
  command_id: commandId,
  aggregate_id: aggregateId,
  new_revision: 1,
  state: "completed",
  result_ref: null,
  event_cursor: watermark,
  accepted_at: "2026-12-26T10:00:00Z",
  operation_id: null,
});

describe("CLDB-615 — renouvellement OAuth d’un compte existant", () => {
  it("transmet account_id et les autorisations consenties lors du renouvellement d’un compte OAuth sélectionné", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: result({
          items: [
            {
              account_id: ACCOUNT_ID,
              provider: "google_drive",
              status: "auth_required",
              client_profile: "ovpt_official",
              profile_ref: null,
              secret_ref_id: null,
              consented_scopes: [
                "openid",
                "https://www.googleapis.com/auth/drive.readonly",
              ],
              revision: 2,
            },
          ],
        }),
        GetSecretReferenceStatus: result({ items: [] }),
        ListAssignments: result({ items: [] }),
      },
      commands: {
        ConnectAccount: (req) => completed(req.command_id, req.aggregate_id),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT} />);
    await screen.findByText("Autorisation à renouveler");
    const renewButton = screen.queryByRole("button", { name: "Renouveler l’autorisation" });
    expect(
      renewButton,
      "CLDB-615 : aucun bouton de renouvellement OAuth avec account_id sur le compte sélectionné",
    ).not.toBeNull();
    if (!renewButton) return;
    await user.click(renewButton);

    const sent = transport.commands("ConnectAccount");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.request.payload).toMatchObject({
      provider: "google_drive",
      auth_mode: "oauth_pkce",
      client_profile: "ovpt_official",
      pkce: true,
      account_id: ACCOUNT_ID,
      requested_scopes: [
        "openid",
        "https://www.googleapis.com/auth/drive.readonly",
      ],
    });
  });

  it("conserve l’ajout d’un compte neuf sans account_id depuis Ajouter un compte", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: result({
          items: [
            {
              account_id: ACCOUNT_ID,
              provider: "google_drive",
              status: "auth_required",
              client_profile: "ovpt_official",
              profile_ref: null,
              secret_ref_id: null,
              consented_scopes: ["openid"],
              revision: 2,
            },
          ],
        }),
        GetSecretReferenceStatus: result({ items: [] }),
        ListAssignments: result({ items: [] }),
      },
      commands: {
        ConnectAccount: (req) => completed(req.command_id, req.aggregate_id),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT} />);
    await user.click(await screen.findByText("Ajouter un compte", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Connecter le compte" }));

    const sent = transport.commands("ConnectAccount");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.request.payload).not.toHaveProperty("account_id");
  });
});
