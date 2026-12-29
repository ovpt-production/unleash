// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000301";
const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const GOOGLE_ACC_ID = "00000000-0000-4000-8000-000000000911";
const NOTION_ACC_ID = "00000000-0000-4000-8000-000000000912";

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

describe("CLDB-453 AssignDocumentScope explicit connector_account_id", () => {
  it("cldb_453_gui_sends_selected_connector_account_id_blocks_non_active_and_displays_assignment_account", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atlas", revision: 1 }]),
        ListConnectorAccounts: okQuery({
          accounts: [
            {
              account_id: GOOGLE_ACC_ID,
              provider: "google_drive",
              client_profile: "ovpt_official",
              consented_scopes: ["drive.readonly"],
              status: "auth_required",
              revision: 2,
            },
            {
              account_id: NOTION_ACC_ID,
              provider: "notion",
              client_profile: "internal_token",
              secret_ref_id: "sec-notion-1",
              consented_scopes: ["read:content"],
              status: "active",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        ListAssignments: okQuery({
          items: [
            {
              assignment_id: "asg-1",
              connector_account_id: NOTION_ACC_ID,
              root: "/Specs",
              access_mode: "read_only",
            },
          ],
          next_cursor: null,
        }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
      },
      commands: {
        AssignDocumentScope: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} projectName="Atlas" />);
    const scopesRegion = await screen.findByRole("region", { name: "Dossiers autorisés" });

    // La liste des dossiers autorisés doit nommer le compte rattaché.
    const activeList = await within(scopesRegion).findByRole("list", {
      name: "Affectations actives",
    });
    const existingItem = await within(activeList).findByText("/Specs");
    const existingRow = existingItem.closest("li");
    expect(
      existingRow?.textContent ?? "",
      "CLDB-453: la liste des dossiers autorisés doit afficher le compte connecteur",
    ).toContain("Notion");

    // Ouvrir le panneau Autoriser un dossier en lecture.
    await user.click(
      within(scopesRegion).getByText("Autoriser un dossier en lecture", { selector: "summary" }),
    );
    const folderInput = within(scopesRegion).getByRole("combobox", { name: "Dossier à autoriser" });
    await user.type(folderInput, "/Contrats RH");
    await user.keyboard("{Escape}");

    // Compte Google Drive (auth_required) sélectionné par défaut : le bouton doit être désactivé.
    const authorizeBtn = within(scopesRegion).getByRole("button", { name: "Autoriser ce dossier" });
    expect(
      authorizeBtn,
      "CLDB-453: Autoriser ce dossier doit être désactivé tant que le compte sélectionné n’est pas actif",
    ).toBeDisabled();

    // Sélectionner Notion (actif) : le bouton devient actif et envoie connector_account_id explicite.
    const accountsRegion = screen.getByRole("region", { name: /Comptes documentaires/i });
    await user.click(within(accountsRegion).getByRole("button", { name: /Notion/i }));
    expect(authorizeBtn).not.toBeDisabled();
    await user.click(authorizeBtn);

    await waitFor(() => {
      expect(transport.commands("AssignDocumentScope")).toHaveLength(1);
    });
    expect(
      transport.commands("AssignDocumentScope")[0]?.request.payload,
      "CLDB-453: AssignDocumentScope doit transmettre explicitement connector_account_id",
    ).toMatchObject({
      connector_account_id: NOTION_ACC_ID,
      root: "/Contrats RH",
      access_mode: "read_only",
    });
  });
});
