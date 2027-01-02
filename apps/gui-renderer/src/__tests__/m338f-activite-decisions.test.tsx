// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-02T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
const el = (s: string) => screen.getByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const edit = async (s: string, v: string) => {
  await act(async () => {
    fireEvent.change(el(s), { target: { value: v } });
    await Promise.resolve();
  });
};
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode } from "react";
import { I18nProvider, resetLocaleForTests } from "../i18n";
afterEach(() => {
  cleanup();
  resetLocaleForTests();
});
const dataScope = {
  workspace_id: null,
  slug: "imprimerie",
  label: "Imprimerie",
  confined: false,
  allow_public_workspace_read: false,
  authorized_workspaces: ["imprimerie"],
};
function View({
  children,
  locale = "fr",
  workspace = true,
}: {
  children: ReactNode;
  locale?: string;
  workspace?: boolean;
}) {
  const base = useRuntimeContext();
  return (
    <I18nProvider initialLocale={locale}>
      <RuntimeContext.Provider
        value={{ ...base, runtimeMode: "web", dataWorkspaceScope: workspace ? dataScope : null }}
      >
        {children}
      </RuntimeContext.Provider>
    </I18nProvider>
  );
}
import { MissionsSpace } from "../spaces/MissionsSpace";
import { ActionInboxDrawer } from "../components/ActionInboxDrawer";
const A = id(10),
  B = id(11),
  row = (mission_id: string, revision = 5) => ({
    mission_id,
    project_id: project,
    title: mission_id === A ? "Relecture été" : "Archives",
    state: "awaiting_decision",
    revision,
    owner_ref: "atelier",
    owner_epoch: 4,
  });
const details = "missions-btn-fermer-les-decisions",
  reason = "missions-input-item-l1104",
  verdict = "missions-select-item-l1084",
  check = "missions-toggle-item-l1115",
  accept = "missions-btn-confirmer-decision-mission",
  choose = "missions-field-mission";
const drawer = "topbar-action-inbox-trigger",
  motive = "action-inbox-drawer-input-mission-verdict-placeholder",
  result = "action-inbox-feedback",
  decide = "inbox-mission-decide-";
type Outcome =
  "success" | "different-command" | "different-mission" | "rejected" | "pending" | "network";
async function mount(useDrawer: boolean, mode: Outcome = "success", options: FixtureConfig = {}) {
  const mutation = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListMissions: q({ items: [row(A)] }),
      ListAlerts: q({ items: [] }),
      InspectRecovery: q({ items: [] }),
      ListDependencies: q({ items: [] }),
      ListDecisions: q({ items: [] }),
      ListAgents: q({ items: [] }),
      GetActivitySnapshot: q({ recent_events: [] }),
      ListInvocations: q({ items: [] }),
      SearchEvents: q({ items: [] }),
      ...options.queries,
    },
    commands: {
      RecordMissionDecision: (cmd) => {
        const receipt = ack(cmd);
        switch (mode) {
          case "different-command":
            return { ...receipt, command_id: id(53) };
          case "different-mission":
            return { ...receipt, aggregate_id: B };
          case "rejected":
            return { ...receipt, state: "rejected" };
          case "pending":
            return { ...receipt, state: "accepted", operation_id: id(89) };
          case "network":
            return fail();
          case "success":
            return receipt;
        }
      },
      ...options.commands,
    },
  });
  render(
    <View workspace={false}>
      {useDrawer ? (
        <ActionInboxDrawer enabled transport={bus} projectId={project} onMutation={mutation} />
      ) : (
        <MissionsSpace transport={bus} />
      )}
    </View>,
  );
  await settle();
  await click(useDrawer ? drawer : details);
  return { bus, mutation };
}
const quick = async () => {
  await edit(motive, "Vérifié en séance");
  await click(decide + A);
};
const prepare = async () => {
  await edit(reason, "Vérifié en séance");
  await click(check);
  expect(el(accept)).toBeEnabled();
};
it("FM01 Le volet mission garde les libellés accessibles, valide par la barre d’espace et transmet les valeurs explicites", async () => {
  const { bus } = await mount(false);
  const user = userEvent.setup();
  expect(el(verdict)).toHaveClass("ovpt-ui-select-control");
  expect(el(check)).toHaveClass("ovpt-ui-checkbox-control");
  expect(el(check)).toHaveAccessibleName(/Relecture été/);
  await user.selectOptions(el(verdict), "rework");
  await edit(reason, "Demande de reprise");
  el(check).focus();
  await user.keyboard(" ");
  expect(el(accept)).toBeEnabled();
  await click(accept);
  expect(bus.commands("RecordMissionDecision")[0]?.request).toMatchObject({
    aggregate_id: A,
    expected_revision: 5,
    payload: {
      subject_id: A,
      reviewed_revision: 5,
      owner_epoch: 4,
      verdict: "rework",
      reason: "Demande de reprise",
      confirmed_explicitly: true,
    },
  });
  expect(el(check)).not.toBeChecked();
});
it("FM02 La décision détaillée ne déclenche pas de lecture de succès pour un reçu d’une autre cible", async () => {
  for (const mode of ["different-command", "different-mission"] as const) {
    const { bus } = await mount(false, mode);
    await prepare();
    const before = bus.queries("ListMissions").length;
    await click(accept);
    expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
    expect(bus.queries("ListMissions")).toHaveLength(before);
    expect(el(reason)).toHaveValue("Vérifié en séance");
    expect(el(accept)).toBeDisabled();
    cleanup();
  }
});
it("FM03 La validation rapide ne doit pas confirmer le reçu d’une autre commande", async () => {
  const { bus, mutation } = await mount(true, "different-command");
  await quick();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  expect(mutation).not.toHaveBeenCalled();
  expect(el(result)).toHaveAttribute("role", "alert");
});
it("FM04 La validation rapide ne doit pas confirmer le reçu d’une autre mission", async () => {
  const { bus, mutation } = await mount(true, "different-mission");
  await quick();
  expect(bus.commands("RecordMissionDecision")[0]?.request.aggregate_id).toBe(A);
  expect(mutation).not.toHaveBeenCalled();
  expect(el(result)).toHaveAttribute("role", "alert");
});
it("FM05 Le chemin rapide distingue un succès sur la bonne mission de la panne de transport", async () => {
  for (const mode of ["success", "network"] as const) {
    const { bus, mutation } = await mount(true, mode);
    await quick();
    expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
    expect(mutation).toHaveBeenCalledTimes(mode === "success" ? 1 : 0);
    expect(el(result)).toHaveAttribute("role", mode === "success" ? "status" : "alert");
    cleanup();
  }
});
it("FM06 Un reçu explicitement refusé doit rester distinct du reçu de réussite dans le tiroir", async () => {
  const { bus, mutation } = await mount(true, "rejected");
  await quick();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  expect(el(result)).toHaveAttribute("role", "alert");
  expect(mutation).not.toHaveBeenCalled();
});
it("FM07 Une décision adressée dans le tiroir n’est pas renvoyée par deux clics sur la même ligne verrouillée", async () => {
  const { bus } = await mount(true);
  bus.hold("RecordMissionDecision");
  await quick();
  expect(el(decide + A)).toBeDisabled();
  await act(async () => {
    fireEvent.click(el(decide + A));
    await Promise.resolve();
  });
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  await act(() => bus.release("RecordMissionDecision"));
  expect(el(decide + A)).toBeEnabled();
});
it("FM08 Dans le tiroir, modifier l’autre ligne ne doit pas libérer la première avant réception de son propre accusé", async () => {
  const { bus } = await mount(true, "success", {
    queries: { ListMissions: q({ items: [row(A), row(B)] }) },
  });
  const fields = screen.getAllByTestId(motive);
  bus.hold("RecordMissionDecision");
  await act(async () => {
    for (const field of fields) fireEvent.change(field, { target: { value: "Vérifié" } });
    await Promise.resolve();
  });
  await click(decide + A);
  expect(el(decide + A)).toBeDisabled();
  await click(decide + B);
  const firstLocked = (el(decide + A) as HTMLButtonElement).disabled;
  await act(() => bus.release("RecordMissionDecision"));
  expect(firstLocked).toBe(true);
});
it("FM09 Si la même mission revient via l’historique, une confirmation pour un autre passage ne doit pas être restaurée", async () => {
  const { bus } = await mount(false, "success", {
    queries: { ListMissions: q({ items: [row(A), row(B)] }) },
  });
  await prepare();
  const go = async (m: string) =>
    act(async () => {
      history.replaceState(null, "", "/?mission=" + m + "&missionDecisions=1");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await Promise.resolve();
    });
  await go(B);
  expect(el(check)).not.toBeChecked();
  expect(el(reason)).toHaveValue("");
  await go(A);
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
  expect(el(check)).not.toBeChecked();
  expect(el(accept)).toBeDisabled();
});
it("FM10 Changer de mission avec le sélecteur puis revenir exige un nouvel accord", async () => {
  const { bus } = await mount(false, "success", {
    queries: { ListMissions: q({ items: [row(A), row(B)] }) },
  });
  await prepare();
  await pick(choose, /Archives/);
  expect(el(check)).not.toBeChecked();
  await pick(choose, /Relecture/);
  expect(el(check)).not.toBeChecked();
  expect(el(accept)).toBeDisabled();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
it("FM11 Une actualisation sur version différente empêche l’usage de la confirmation antérieure", async () => {
  let rev = 5;
  const { bus } = await mount(false, "success", {
    queries: { ListMissions: () => q({ items: [row(A, rev)] }) },
  });
  await prepare();
  rev = 6;
  await click("hierarchy-btn-actualiser");
  await settle();
  expect(bus.queries("ListMissions").length).toBeGreaterThan(1);
  expect(el(check)).not.toBeChecked();
  expect(el(accept)).toBeDisabled();
  expect(el(reason)).toHaveValue("Vérifié en séance");
});
it("FM12 Après un changement du motif la confirmation est retirée et aucune commande n’est envoyée", async () => {
  const { bus } = await mount(false);
  await prepare();
  await edit(reason, "Correction de séance");
  expect(el(check)).not.toBeChecked();
  expect(el(accept)).toBeDisabled();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
it("FM13 Une révision manquante dans le tiroir ne doit pas être remplacée d’office par une version 1", async () => {
  const { bus } = await mount(true, "success", {
    queries: { ListMissions: q({ items: [{ ...row(A), revision: null }] }) },
  });
  await quick();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
