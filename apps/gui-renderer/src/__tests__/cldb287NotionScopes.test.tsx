// SPDX-License-Identifier: Apache-2.0

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_ID = "00000000-0000-4000-8000-000000000100";
const NOTION_ACCOUNT_ID = "00000000-0000-4000-8000-000000000203";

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

async function pickSmartOption(
  user: ReturnType<typeof userEvent.setup>,
  comboboxName: string,
  optionName: string,
) {
  const input = screen.getByRole("combobox", { name: comboboxName });
  const group = input.closest("[role=group]") as HTMLElement;
  await user.click(within(group).getByRole("button", { name: /Afficher les choix/ }));
  await user.click(await screen.findByRole("option", { name: optionName }));
}

describe("CLDB-287 Connecteur Notion aligné sur la portée réelle read_content", () => {
  it("cldb_287_affiche_actif_lecture_pour_un_compte_notion_avec_read_content", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery([
          {
            account_id: NOTION_ACCOUNT_ID,
            provider: "notion",
            status: "active",
            consented_scopes: ["read_content"],
            client_profile: "ovpt_official",
          },
        ]),
        GetSecretReferenceStatus: okQuery({ references: [] }),
        ListAssignments: okQuery([]),
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} />);
    const accountsRegion = screen.getByRole("region", { name: "Comptes documentaires connectés" });
    expect(await within(accountsRegion).findByText("Notion")).toBeVisible();
    expect(within(accountsRegion).getByText("Actif · lecture")).toBeVisible();
    expect(within(accountsRegion).getByText("Lire le contenu")).toBeVisible();
    expect(within(accountsRegion).queryByText("Autorisation spécifique au fournisseur")).toBeNull();
  });

  it("cldb_287_propose_uniquement_read_content_et_jamais_read_metadata_ni_read_content_mcp_pour_notion", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListConnectorAccounts: okQuery([]),
        GetSecretReferenceStatus: okQuery({ references: [] }),
        ListAssignments: okQuery([]),
      },
      commands: {
        ConnectAccount: okReceipt,
      },
    });

    render(<ConnectorsSpace transport={transport} projectId={PROJECT_ID} />);
    await user.click(screen.getByText("Ajouter un compte", { selector: "summary" }));
    await pickSmartOption(user, "Fournisseur documentaire", "Notion");

    await user.click(screen.getByText("Options d’authentification", { selector: "summary" }));
    await pickSmartOption(user, "Connexion Notion", "Autoriser dans le navigateur");

    const scopeInput = screen.getByRole("combobox", { name: "Ajouter une autorisation connue" });
    const scopeGroup = scopeInput.closest("[role=group]") as HTMLElement;
    await user.click(within(scopeGroup).getByRole("button", { name: /Afficher les choix/ }));
    expect(screen.queryByRole("option", { name: "Lire les métadonnées" })).toBeNull();
    await user.click(await screen.findByRole("option", { name: "Lire le contenu" }));

    await user.click(screen.getByRole("button", { name: "Connecter le compte" }));
    const sent = transport.commands("ConnectAccount")[0]?.request.payload as {
      provider?: string;
      requested_scopes?: string[];
    };
    expect(sent.provider).toBe("notion");
    expect(sent.requested_scopes).toEqual(["read_content"]);
  });
});
