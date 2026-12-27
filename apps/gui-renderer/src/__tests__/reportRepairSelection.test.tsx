// SPDX-License-Identifier: Apache-2.0
// T-F014-007. Aucun message ne quitte la fixture.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { FixtureTransport } from "../test/fixtureTransport";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
// Les panneaux de texte et de comparaison ne participent pas au choix de la version.
vi.mock("../components/DiffAndReportPanel", () => ({ DiffAndReportPanel: () => null }));
const project = "00000000-0000-4000-8000-000000000101";
const report = "00000000-0000-4000-8000-000000000102";
const reply = (result: unknown): QueryResponse => ({
  request_id: project,
  result,
  watermark: null,
});
const command = (req: GuiCommandInput): CommandReceipt => ({
  aggregate_id: req.aggregate_id,
  receipt_id: report,
  command_id: req.command_id,
  state: "accepted",
  new_revision: 1,
  accepted_at: "2026-12-01T10:00:00Z",
  event_cursor: { stream_id: project, sequence: 1 },
  operation_id: null,
});
const entry = (name: string) => ({
  automation_id: "auto." + name,
  status: "published",
  version: name === "nord" ? 1 : 7,
});
type Stage = "ready" | "empty" | "error" | "other" | "reversed" | "absent" | "unavailable";
const submit = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Demander une réparation" });
async function invoke() {
  await act(async () => {
    fireEvent.click(submit());
    await Promise.resolve();
  });
}
async function mount(initial: Stage, delay?: "SearchAutomations" | "GetAutomationVersion") {
  let stage = initial;
  const bus = new FixtureTransport({
    queries: {
      ListProjects: reply([{ project_id: project, name: "Atlas", revision: 1 }]),
      ListReports: reply([
        {
          report_id: report,
          title: "Rapport du projet",
          scope: "project",
          status: "complete",
          revision: 1,
        },
      ]),
      SearchAutomations: () => {
        if (stage === "error") throw new Error("Catalogue indisponible");
        const names =
          stage === "empty"
            ? []
            : stage === "other"
              ? ["nord"]
              : stage === "reversed"
                ? ["sud", "nord"]
                : ["nord", "sud"];
        return reply({ items: names.map(entry), next_cursor: null });
      },
      GetAutomationVersion: ({ payload }) => {
        if (stage === "absent") return reply({});
        if (stage === "unavailable") throw new Error("Lecture impossible");
        return reply({
          automation_version_id: "av-" + String(payload.entry_id) + "-" + String(payload.version),
          entry_id: payload.entry_id,
          version: payload.version,
        });
      },
    },
    commands: { RepairAutomation: command },
  });
  if (delay) bus.hold(delay);
  await act(async () => {
    render(<ReportsSpace transport={bus} reportAst={null} diff={null} />);
    await Promise.resolve();
  });
  fireEvent.click(await screen.findByText("Réparation d’automatisation", { selector: "summary" }));
  return {
    bus,
    refresh: async (next: Stage) => {
      stage = next;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Actualiser" }));
        await Promise.resolve();
      });
    },
  };
}
async function choose(name: string) {
  const box = screen.getByRole("combobox", { name: "Automatisation à réparer" });
  const user = userEvent.setup();
  await user.clear(box);
  await user.type(box, "auto.");
  const option = await screen.findByRole("option", { name: new RegExp(name) });
  await user.click(option);
}
it.each(["SearchAutomations", "GetAutomationVersion"] as const)(
  "attend la fin de %s avant de proposer une source",
  async (delay) => {
    const { bus } = await mount("ready", delay);
    if (delay === "GetAutomationVersion") {
      await choose("nord");
    }
    const disabled = submit().disabled;
    await invoke();
    const calls = bus.commands("RepairAutomation").map((c) => c.request.payload);
    await act(async () => bus.release(delay));
    expect({ disabled, calls }, "aucune demande sans la version source").toEqual({
      disabled: true,
      calls: [],
    });
    if (delay === "SearchAutomations") {
      await choose("nord");
    }
    expect(submit()).toBeEnabled();
    await invoke();
    expect(bus.commands("RepairAutomation")).toHaveLength(1);
    expect(bus.commands("RepairAutomation")[0]?.request.payload).toMatchObject({
      source_report_id: report,
      source_automation_version_id: "av-auto.nord-1",
    });
  },
);
it.each(["empty", "error"] as const)(
  "la recherche %s ne propose pas un rapport sans sa version",
  async (stage) => {
    const { bus, refresh } = await mount(stage);
    const disabled = submit().disabled;
    await invoke();
    expect(
      { disabled, calls: bus.commands("RepairAutomation").length },
      "aucune demande sans la version source",
    ).toEqual({ disabled: true, calls: 0 });
    await refresh("ready");
    await choose("nord");
    expect(submit()).toBeEnabled();
  },
);
it.each(["other", "reversed", "error"] as const)(
  "préserve le choix explicite sous actualisation %s",
  async (next) => {
    const { bus, refresh } = await mount("ready");
    await choose("sud");
    expect(bus.queries("GetAutomationVersion").at(-1)?.request.payload).toEqual({
      entry_id: "auto.sud",
      version: 7,
    });
    await refresh(next);
    const valid = next === "reversed";
    expect(submit().disabled, "le choix de la septième version reste explicite").toBe(!valid);
    if (!valid) {
      if (next === "other")
        expect(screen.getByText(/La version choisie ne figure plus/)).toBeVisible();
      else expect(screen.getByText(/Lecture du catalogue impossible/)).toBeVisible();
      await invoke();
      expect(bus.commands("RepairAutomation")).toHaveLength(0);
      if (next === "other") await choose("nord");
      else await refresh("ready");
    }
    expect(submit()).toBeEnabled();
    await invoke();
    expect(bus.commands("RepairAutomation")[0]?.request.payload).toMatchObject({
      source_report_id: report,
      source_automation_version_id: next === "other" ? "av-auto.nord-1" : "av-auto.sud-7",
    });
  },
);
it.each(["absent", "unavailable"] as const)(
  "une relecture de version %s reste explicite jusqu’au retour des données",
  async (stage) => {
    const { bus, refresh } = await mount(stage);
    await choose("nord");
    expect(submit()).toBeDisabled();
    expect(
      screen.queryByText(/Version source indisponible/) !== null,
      "diagnostic de version non disponible",
    ).toBe(true);
    expect(screen.getByText(/Version source indisponible/)).toBeVisible();
    await refresh("ready");
    expect(submit()).toBeEnabled();
    expect(screen.queryByText(/Version source indisponible/)).toBeNull();
    expect(bus.commands("RepairAutomation")).toHaveLength(0);
  },
);
