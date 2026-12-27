// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, QueryResponse, TransportAdapter } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000301";
const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const CONSENT_URL =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo&response_type=code";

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

describe("CLDB-455 OAuth consent_url presentation and opening", () => {
  it("cldb_455_gui_renders_copyable_consent_url_and_invokes_host_opener", async () => {
    const user = userEvent.setup();
    const openedUrls: string[] = [];
    const base = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atlas", revision: 1 }]),
        ListConnectorAccounts: okQuery({ accounts: [], next_cursor: null }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
        GetAccountConnection: ({ payload }) =>
          okQuery({
            connection_id:
              typeof payload.connection_id === "string" ? payload.connection_id : "",
            state: "user_action_required",
            consent_url: CONSENT_URL,
          }),
      },
      commands: {
        ConnectAccount: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
      },
    });
    const transport: TransportAdapter & {
      openOAuthConsentUrl?: (url: string) => Promise<void>;
    } = {
      executeQuery: (op, req) => base.executeQuery(op, req),
      submitCommand: (op, req) => base.submitCommand(op, req),
      subscribeEvents: (req, onNotif) => base.subscribeEvents(req, onNotif),
      renderMarkdownAst: (md) => base.renderMarkdownAst(md),
      listExposedOperations: () => base.listExposedOperations(),
      openOAuthConsentUrl: (url: string) => {
        openedUrls.push(url);
        return Promise.resolve();
      },
    };

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} projectName="Atlas" />);
    const accountsRegion = await screen.findByRole("region", { name: /Comptes documentaires/i });
    await user.click(
      within(accountsRegion).getByText("Ajouter un compte", { selector: "summary" }),
    );
    await user.click(within(accountsRegion).getByRole("button", { name: "Connecter le compte" }));

    const trackingRegion = await screen.findByRole("region", { name: "Connexion en cours" });
    const openBtn = await within(trackingRegion).findByRole("button", {
      name: /Ouvrir la page d.?autorisation/i,
    });
    const urlField = within(trackingRegion).getByRole("textbox", {
      name: /Adresse d.?autorisation OAuth/i,
    });
    expect(urlField).toHaveValue(CONSENT_URL);

    await user.click(openBtn);
    await waitFor(() => {
      expect(openedUrls).toEqual([CONSENT_URL]);
    });
  });
});
