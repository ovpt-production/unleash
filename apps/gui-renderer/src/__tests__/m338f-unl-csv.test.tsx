// SPDX-License-Identifier: Apache-2.0
// Révision et reçus synthétiques. Le seul transport est FixtureTransport.
import { createHash } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { FixtureTransport } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";

const id = (n: number) => "79000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  workflow = id(2),
  version = id(3);
const csv = "dr-" + "a".repeat(64);
const report = "evaluation-report:aer-data-" + "b".repeat(64);
// Même conversion du nom de révision en UUID de reçu que store/src/events.rs:287-296.
function revisionAggregate(revision: string) {
  const hex = createHash("sha256").update(revision).digest("hex").slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
const assigned = revisionAggregate(csv);
const q = (result: unknown) => ({ result, request_id: id(5), watermark: null });
const ack = (
  cmd: GuiCommandInput,
  aggregate_id: string,
  ref: string,
  revision: number,
): CommandReceipt => ({
  aggregate_id,
  command_id: cmd.command_id,
  receipt_id: id(6 + revision),
  state: "completed",
  accepted_at: "2027-01-02T03:04:05Z",
  event_cursor: { stream_id: id(9), sequence: 11 + revision },
  operation_id: null,
  result_ref: ref,
  new_revision: revision,
});
const initial = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows/automations");
  sessionStorage.clear();
});
afterEach(() => {
  history.replaceState(null, "", initial);
  sessionStorage.clear();
});
const click = async (target: string) => {
  const node = await screen.findByTestId(target);
  expect(node).toBeEnabled();
  await act(async () => {
    fireEvent.click(node);
    await Promise.resolve();
  });
};
const choose = async (key: string, value: string) => {
  const prefix = "automation-data-tools-field-" + key + "-";
  await click(prefix + "toggle");
  await click(prefix + "option-" + value);
};
const inspect = "shared-btn-reessayer-l-inspection-du-re";
const validate = "automation-data-tools-btn-valider-donnees-csv";
const confirm = "shared-alert-item-l2223";
const imported = () => screen.queryByTestId("csv-revision-summary") !== null;
type Mode = "direct" | "relecture" | "autre" | "incomplet" | "historique" | "indisponible";
async function open(importMode: Mode = "direct", validationMode: Mode = "direct") {
  let stored: CommandReceipt | undefined;
  function dispatch(mode: Mode, receipt: CommandReceipt) {
    if (mode === "direct") return receipt;
    if (mode === "autre") return { ...receipt, aggregate_id: id(31) };
    stored = mode === "incomplet" ? { ...receipt, receipt_id: "" } : receipt;
    throw Object.assign(new Error("Confirmation non reçue"), { code: "OutcomeUnknown" });
  }
  const automation = {
    automation_id: "auto.bilan",
    version: 2,
    status: "published",
    mode: "replay",
  };
  const bus = new FixtureTransport({
    queries: {
      SearchAutomations: (r) => q({ items: r.payload.status === "draft" ? [] : [automation] }),
      GetProject: q({
        project_id: project,
        name: "Ventes",
        sources: [{ kind: "local", label: "Juin", path_or_uri: "data/juin.csv", read_only: true }],
        repositories: [],
      }),
      GetAutomationVersion: q({
        automation_version_id: version,
        content_hash: "sha256:" + "c".repeat(64),
        modes: [{ automation_mode: "replay", workflow_version_id: workflow }],
      }),
      GetWorkflowVersion: q({
        workflow_version_id: workflow,
        content_hash: "sha256:" + "d".repeat(64),
      }),
      GetAutomationDataRevision: q({ data_revision_id: csv, row_count: 1 }),
      GetCommandReceipt: () =>
        q({
          lineage_status:
            importMode === "historique" || validationMode === "historique"
              ? "historical"
              : "current",
          receipt: importMode === "indisponible" ? null : stored,
        }),
    },
    commands: {
      ImportAutomationData: (r) =>
        dispatch(importMode, ack(r, r.aggregate_id, "automation-data:" + csv, 1)),
      ValidateAutomationData: (r) => dispatch(validationMode, ack(r, assigned, report, 2)),
    },
  });
  render(
    <AutomationDataTools
      projectId={project}
      transport={bus}
      template="template.reconcile-csv"
      parameters={{ max_items: 25 }}
      goal="Rapport"
      modelPolicy="forbidden"
      setAutomationId={vi.fn()}
    />,
  );
  await choose("version-a-examiner", "auto.bilan-2");
  await choose("fichier-csv-du-projet", "data-juin.csv");
  await click("automation-data-tools-btn-importer-donnees-csv");
  expect(bus.commands("ImportAutomationData")).toHaveLength(1);
  expect(bus.commands("ImportAutomationData")[0]?.request).toMatchObject({
    project_id: project,
    payload: { source: { kind: "project_file", path: "data/juin.csv" } },
  });
  return bus;
}
async function recover(
  bus: FixtureTransport,
  op: "ImportAutomationData" | "ValidateAutomationData",
) {
  await click(inspect);
  expect(bus.commands(op)).toHaveLength(1);
  expect(bus.queries("GetCommandReceipt").map((c) => c.request)).toEqual([
    { project_id: project, payload: { command_id: bus.commands(op)[0]?.request.command_id } },
  ]);
}
async function validateCsv(bus: FixtureTransport) {
  await screen.findByTestId("csv-revision-summary");
  await waitFor(() => {
    expect(screen.getByTestId(validate)).toBeEnabled();
  });
  await click(validate);
  const issued = bus.commands("ValidateAutomationData");
  expect(issued).toHaveLength(1);
  expect(issued[0]?.request.aggregate_id).not.toBe(assigned);
  expect(issued[0]?.request.payload).toEqual({
    data_revision_id: csv,
    automation_version_id: version,
    automation_mode: "replay",
  });
}
function effects(bus: FixtureTransport) {
  return {
    confirmed: screen.queryByTestId(confirm) !== null,
    inspection: screen.queryByTestId(inspect) !== null,
    reads: bus
      .queries("GetAutomationDataRevision")
      .map((c) => c.request.payload.data_revision_id === csv),
    imported: imported(),
  };
}
it("FC01 · Le reçu direct du serveur de validation provoque la seconde lecture de la bonne révision", async () => {
  const bus = await open();
  await validateCsv(bus);
  expect(effects(bus)).toEqual({
    confirmed: true,
    inspection: false,
    reads: [true, true],
    imported: true,
  });
});
it("FC02 · Après perte de la réponse, le même reçu courant de validation provoque la même seconde lecture", async () => {
  const bus = await open("direct", "relecture");
  await validateCsv(bus);
  await recover(bus, "ValidateAutomationData");
  const observed = effects(bus);
  expect(observed, JSON.stringify(observed)).toEqual({
    confirmed: true,
    inspection: false,
    reads: [true, true],
    imported: true,
  });
});
it("FC03 · Un reçu historique de validation ne déverrouille pas le bouton", async () => {
  const bus = await open("direct", "historique");
  await validateCsv(bus);
  await recover(bus, "ValidateAutomationData");
  expect(effects(bus)).toEqual({
    confirmed: false,
    inspection: true,
    reads: [true],
    imported: true,
  });
});
it("FC04 · L’import retrouvé par sa commande et son agrégat se termine une seule fois", async () => {
  const bus = await open("relecture");
  await recover(bus, "ImportAutomationData");
  expect(effects(bus)).toEqual({
    confirmed: true,
    inspection: false,
    reads: [true],
    imported: true,
  });
});
it("FC05 · Un autre agrégat sur l’import direct ne doit pas confirmer la révision d’un tiers", async () => {
  const bus = await open("autre");
  const observed = effects(bus);
  expect(observed, JSON.stringify(observed)).toEqual({
    confirmed: false,
    inspection: true,
    reads: [],
    imported: false,
  });
});
it("FC06 · Un reçu sans identifiant à la relecture ne peut pas définir la nouvelle révision CSV", async () => {
  const bus = await open("incomplet");
  await recover(bus, "ImportAutomationData");
  const observed = effects(bus);
  expect(observed, JSON.stringify(observed)).toEqual({
    confirmed: false,
    inspection: true,
    reads: [],
    imported: false,
  });
});
it("FC07 · La relecture sans reçu conserve la possibilité de réinspection sans nouvel import", async () => {
  const bus = await open("indisponible");
  await recover(bus, "ImportAutomationData");
  expect(effects(bus)).toEqual({ confirmed: false, inspection: true, reads: [], imported: false });
});
