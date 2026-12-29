// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type {
  CommandReceipt,
  NativeSecretImportOutcome,
  NativeSecretImportSpec,
  QueryResponse,
  TransportAdapter,
} from "../ipc/types";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000301";
const PROJECT_ID = "00000000-0000-4000-8000-000000000101";
const EXISTING_NOTION_ACC_ID = "00000000-0000-4000-8000-000000000901";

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

describe("CLDB-452 Notion token renewal host alignment & latest active secret selection", () => {
  it("cldb_452_gui_binds_secret_ref_to_import_session_and_selects_latest_active_ref", async () => {
    const user = userEvent.setup();
    const nativeCalls: NativeSecretImportSpec[] = [];
    const base = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atlas", revision: 1 }]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListConnectorAccounts: okQuery({
          accounts: [
            {
              account_id: EXISTING_NOTION_ACC_ID,
              provider: "notion",
              display_name: "Notion Equipe",
              client_profile: "internal_token",
              secret_ref_id: "sec-notion-old",
              consented_scopes: ["read:metadata"],
              status: "auth_required",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({
          items: [
            {
              secret_ref_id: "sec-notion-old",
              namespace: "connectors",
              purpose: "connector_auth",
              target_kind: "connector",
              target_id: EXISTING_NOTION_ACC_ID,
              status: "active",
              revision: 1,
              created_at_ms: 1000,
              updated_at_ms: 1000,
            },
            {
              secret_ref_id: "sec-notion-new",
              namespace: "connectors",
              purpose: "connector_auth",
              target_kind: "connector",
              target_id: EXISTING_NOTION_ACC_ID,
              status: "active",
              revision: 1,
              created_at_ms: 2000,
              updated_at_ms: 2000,
            },
            {
              secret_ref_id: "sec-notion-revoked",
              namespace: "connectors",
              purpose: "connector_auth",
              target_kind: "connector",
              target_id: EXISTING_NOTION_ACC_ID,
              status: "revoked_local",
              revision: 2,
              created_at_ms: 3000,
              updated_at_ms: 3000,
            },
          ],
        }),
      },
      commands: {
        BeginSecretImport: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
        SetSecretReference: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
        ConnectAccount: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 3),
      },
    });
    const transport: TransportAdapter = {
      executeQuery: (op, req) => base.executeQuery(op, req),
      submitCommand: (op, req) => base.submitCommand(op, req),
      subscribeEvents: (req, onNotif) => base.subscribeEvents(req, onNotif),
      renderMarkdownAst: (md) => base.renderMarkdownAst(md),
      listExposedOperations: () => base.listExposedOperations(),
      completeNativeSecretImport: (
        spec: NativeSecretImportSpec,
      ): Promise<NativeSecretImportOutcome> => {
        nativeCalls.push(spec);
        return Promise.resolve({
          import_session_id: spec.import_session_id,
          secret_ref_id: spec.secret_ref_id,
          state: "completed",
          byte_length_accepted: 16,
        });
      },
    };

    const { unmount } = render(<SettingsSpace transport={transport} />);
    await user.click(screen.getByRole("tab", { name: "Sécurité & Garde" }));
    await user.click(screen.getByRole("button", { name: "Coffre de secrets" }));
    const secretTypeCombo = screen.getByRole("combobox", { name: "Type de secret" });
    await user.clear(secretTypeCombo);
    await user.type(secretTypeCombo, "Connecteur");
    await user.click(await screen.findByRole("option", { name: /Connecteur/i }));
    await user.click(screen.getByText("Paramètres avancés de l’import", { selector: "summary" }));
    const targetInput = screen.getByRole("textbox", { name: "Identifiant du compte" });
    await user.clear(targetInput);
    await user.type(targetInput, EXISTING_NOTION_ACC_ID);
    await user.click(screen.getByRole("button", { name: "Importer un secret" }));

    await waitFor(() => {
      expect(base.commands("SetSecretReference")).toHaveLength(1);
    });
    const beginReq = base.commands("BeginSecretImport")[0]?.request;
    const setRefReq = base.commands("SetSecretReference")[0]?.request;
    expect(
      beginReq?.aggregate_id,
      "CLDB-452: import_session_id doit être distinct du compte",
    ).not.toBe(EXISTING_NOTION_ACC_ID);
    expect(beginReq?.payload).toMatchObject({
      target_kind: "connector",
      target_id: EXISTING_NOTION_ACC_ID,
    });
    expect(nativeCalls).toHaveLength(1);
    expect(nativeCalls[0]?.import_session_id).toBe(beginReq?.aggregate_id);
    expect(
      nativeCalls[0]?.secret_ref_id,
      "CLDB-452: secret_ref_id doit égaler import_session_id pour correspondre à la liaison hôte Tauri",
    ).toBe(beginReq?.aggregate_id);
    expect(setRefReq?.aggregate_id).toBe(beginReq?.aggregate_id);
    expect(setRefReq?.payload).toMatchObject({
      secret_ref_id: beginReq?.aggregate_id,
      target_kind: "connector",
      target_id: EXISTING_NOTION_ACC_ID,
    });
    unmount();

    render(<ConnectorsSpace transport={transport} />);
    const accountsRegion = await screen.findByRole("region", { name: /Comptes documentaires/i });
    await user.click(
      within(accountsRegion).getByText("Ajouter un compte", { selector: "summary" }),
    );
    await user.click(screen.getByRole("combobox", { name: "Fournisseur documentaire" }));
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Notion" }));
    await user.click(screen.getByRole("button", { name: "Connecter avec la référence" }));
    await waitFor(() => {
      expect(base.commands("ConnectAccount")).toHaveLength(1);
    });
    const connectReq = base.commands("ConnectAccount")[0]?.request;
    expect(
      connectReq?.aggregate_id,
      "CLDB-452: ConnectAccount sur compte existant doit utiliser un attempt aggregate_id neuf",
    ).not.toBe(EXISTING_NOTION_ACC_ID);
    expect(
      connectReq?.payload.secret_ref_id,
      "CLDB-452: ConnectorSetup doit sélectionner la référence active la plus récente",
    ).toBe("sec-notion-new");
    expect(connectReq).toMatchObject({
      expected_revision: 2,
      payload: {
        provider: "notion",
        auth_mode: "secret_ref",
        secret_ref_id: "sec-notion-new",
        account_id: EXISTING_NOTION_ACC_ID,
      },
    });
  });

  it("cldb_452_gui_prefers_rotated_ref_over_bound_ref_when_timestamps_match", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atlas", revision: 1 }]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListConnectorAccounts: okQuery({
          accounts: [
            {
              account_id: EXISTING_NOTION_ACC_ID,
              provider: "notion",
              display_name: "Notion Equipe",
              client_profile: "internal_token",
              secret_ref_id: "sec-notion-old",
              consented_scopes: ["read:metadata"],
              status: "auth_required",
              revision: 2,
            },
          ],
          next_cursor: null,
        }),
        ListAssignments: okQuery({ items: [], next_cursor: null }),
        GetSecretReferenceStatus: okQuery({
          items: [
            {
              secret_ref_id: "sec-notion-old",
              namespace: "connectors",
              purpose: "connector_auth",
              target_kind: "connector",
              target_id: EXISTING_NOTION_ACC_ID,
              status: "active",
              revision: 1,
              created_at_ms: 2000,
              updated_at_ms: 2000,
            },
            {
              secret_ref_id: "sec-notion-rotated",
              namespace: "connectors",
              purpose: "connector_auth",
              target_kind: "connector",
              target_id: EXISTING_NOTION_ACC_ID,
              status: "active",
              revision: 1,
              created_at_ms: 2000,
              updated_at_ms: 2000,
            },
          ],
        }),
      },
      commands: {
        ConnectAccount: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 3),
      },
    });

    render(<ConnectorsSpace transport={transport} />);
    const accountsRegion = await screen.findByRole("region", { name: /Comptes documentaires/i });
    await user.click(
      within(accountsRegion).getByText("Ajouter un compte", { selector: "summary" }),
    );
    await user.click(screen.getByRole("combobox", { name: "Fournisseur documentaire" }));
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Notion" }));
    await user.click(screen.getByRole("button", { name: "Connecter avec la référence" }));
    await waitFor(() => {
      expect(transport.commands("ConnectAccount")).toHaveLength(1);
    });
    expect(
      transport.commands("ConnectAccount")[0]?.request.payload.secret_ref_id,
      "CLDB-452: à horodatage égal, ConnectorSetup doit privilégier la référence non encore liée",
    ).toBe("sec-notion-rotated");
  });
});
