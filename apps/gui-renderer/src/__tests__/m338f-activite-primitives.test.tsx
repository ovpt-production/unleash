// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const el = (s: string) => screen.getByTestId(s);
const has = (s: string) => screen.queryByTestId(s);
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

const mock = () => ({
  state: { kind: "idle" } as const,
  submit: vi
    .fn<
      (
        operation: string,
        options?: {
          projectId?: string | null;
          aggregateId?: string;
          expectedRevision?: number;
          payload?: Record<string, unknown>;
        },
      ) => Promise<boolean>
    >()
    .mockResolvedValue(false),
  submitReceipt: vi.fn().mockResolvedValue(null),
  retryPreserved: vi.fn().mockResolvedValue(undefined),
  inspectReceipt: vi.fn().mockResolvedValue(undefined),
});
const m = {
  id: id(6),
  projectId: project,
  title: "Vérifier",
  state: "active",
  revision: 8,
  ownerRef: "atelier",
  ownerEpoch: 2,
  leaderAgentId: null,
  ownerAgentId: null,
};
import { AgentCreationForm } from "../spaces/AgentCreationForm";
import { AgentDelegationForm } from "../spaces/AgentDelegationForm";
import { AgentsSpace } from "../spaces/AgentsSpace";
import { MissionsSpace } from "../spaces/MissionsSpace";
import { ReportComparison } from "../spaces/ReportComparison";
import { decodeReportChoices, decodeReportSnapshot } from "../spaces/reportPresentation";
const title = "agent-creation-form-disclosure-details-techniques-de-la-tac",
  keyField = "agent-creation-form-input-item-l517",
  revision = "agent-creation-form-input-item-l532",
  task = "agent-creation-form-btn-creer-agent",
  delegate = "agent-delegation-form-select-item-l593",
  owner = "agent-delegation-form-toggle-creer-le-responsable-du-proj",
  role = "agent-delegation-form-field-role-publie",
  objective = "agent-delegation-form-input-item-l724",
  create = "agent-delegation-form-btn-creer-l-agent-de-niveau",
  missionControls = "missions-btn-fermer-les-decisions",
  verdict = "missions-select-item-l1084";
const chosen = {
  mission_id: m.id,
  title: "Calcul",
  state: "active",
  revision: m.revision,
  project_id: project,
};
function service(cfg: FixtureConfig = {}) {
  return new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papier" }]),
      GetOverview: q({ tasks: [] }),
      ListMissions: q({ items: [chosen] }),
      ListAlerts: q({ items: [] }),
      ListAgents: q({ items: [] }),
      ListInvocations: q({ items: [] }),
      GetActivitySnapshot: q({ recent_events: [] }),
      ListDependencies: q({ items: [] }),
      ListDecisions: q({ items: [] }),
      SearchEvents: q({ items: [] }),
      SearchRoles: q({
        items: [{ id: "Atelier", version_id: id(86), version: 1, status: "published" }],
      }),
      ...cfg.queries,
    },
    commands: { ...cfg.commands },
  });
}
it("FC01 Le nouveau dépliant de tâche garde la référence et la révision saisies lors du repli", async () => {
  const bus = service(),
    cmd = mock();
  render(
    <View locale="en">
      <AgentCreationForm
        transport={bus}
        projectId={project}
        mission={m}
        command={cmd}
        attempt={0}
      />
    </View>,
  );
  await settle();
  expect(el(title)).toHaveTextContent("Task technical details");
  expect(el(title).parentElement).toHaveClass("ovpt-disclosure");
  await click(title);
  await edit(keyField, id(47));
  await edit(revision, "6");
  expect(el(task)).toBeEnabled();
  await click(title);
  expect(el(keyField)).not.toBeVisible();
  await click(title);
  expect(el(revision)).toHaveValue(6);
  expect(el(keyField)).toHaveValue(id(47));
  await click(task);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toMatchObject({
    mission_id: m.id,
    task_revision: 6,
    task_id: id(47),
  });
});
async function form(locale: string) {
  const bus = service(),
    cmd = mock();
  render(
    <View locale={locale}>
      <AgentDelegationForm
        transport={bus}
        projectId={project}
        mission={m}
        command={cmd}
        attempt={0}
        initialLevel="N+2"
      />
    </View>,
  );
  await settle();
  return cmd;
}
it("FC02 Le sélecteur de délégation et la case de responsable sont correctement nommés en anglais", async () => {
  const cmd = await form("en");
  expect(el(delegate)).toHaveAccessibleName("Responsibility level");
  expect(el(owner)).toHaveAccessibleName("Create project owner");
  expect(el(owner)).toHaveClass("ovpt-ui-checkbox-control");
  expect(el(delegate)).toHaveClass("ovpt-ui-select-control");
  const user = userEvent.setup();
  await user.selectOptions(el(delegate), "N");
  expect(has(owner)).toBeNull();
  await user.selectOptions(el(delegate), "N+2");
  expect(el(owner)).toBeChecked();
  await pick(role, /Atelier/);
  await edit(objective, "Tri");
  await click(create);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toEqual({
    mode: "bootstrap_project_leader",
    level: "N+2",
    role_binding_ref: id(86),
    objective: "Tri",
  });
});
it("FC03 En français l’en-tête du formulaire responsable est rendu avec sa case", async () => {
  await form("fr");
  expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Organiser ce projet");
  expect(el(owner)).toBeChecked();
});
it("FC04 En anglais le titre de création du responsable doit basculer avec les autres contrôles", async () => {
  await form("en");
  expect(el(owner)).toHaveAccessibleName("Create project owner");
  expect(screen.getByRole("heading", { level: 3 })).not.toHaveTextContent("Organiser ce projet");
});
it("FC05 Les quatre décisions françaises restent sélectionnables sans effet de commande", async () => {
  const bus = service();
  render(
    <View locale="fr">
      <MissionsSpace transport={bus} />
    </View>,
  );
  await settle();
  await click(missionControls);
  const options = within(el(verdict)).getAllByRole("option");
  expect(options).toHaveLength(4);
  expect(options[1]).toHaveTextContent("Demander une reprise");
  for (const value of ["fail", "rework", "escalate", "accept"]) {
    await userEvent.setup().selectOptions(el(verdict), value);
    expect(el(verdict)).toHaveValue(value);
  }
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
it("FC06 L’option reprise doit être traduite comme la clôture en anglais", async () => {
  const bus = service();
  render(
    <View locale="en">
      <MissionsSpace transport={bus} />
    </View>,
  );
  await settle();
  await click(missionControls);
  const options = within(el(verdict)).getAllByRole("option");
  expect(options).toHaveLength(4);
  expect(options[0]).toHaveTextContent("Accept closure");
  expect(options[1]).not.toHaveTextContent("Demander une reprise");
});
it("FC07 Le détail d’un conflit de pause reste consultable après la migration du dépliant", async () => {
  const bus = service({
    commands: {
      PauseMission: () => {
        throw Object.assign(new Error("Modification concurrente"), { code: "Conflict" });
      },
    },
  });
  history.replaceState(null, "", "/?agentTab=commands");
  render(
    <View workspace={false}>
      <AgentsSpace transport={bus} />
    </View>,
  );
  await settle();
  await click("agents-btn-pause-mission");
  const label = "agents-disclosure-details-du-refus";
  await click(label);
  expect(el(label).parentElement).toHaveClass("ovpt-disclosure");
  expect(el(label).closest("details")?.open).toBe(true);
  expect(el(label).parentElement).toHaveTextContent("Conflict · PauseMission");
  await click(label);
  expect(el(label).closest("details")?.open).toBe(false);
  expect(bus.commands("PauseMission")).toHaveLength(1);
});
it("FC08 Une comparaison repliée puis rouverte conserve la bonne référence et ne lance pas une deuxième comparaison", async () => {
  const first = {
      report_id: id(47),
      title: "Notes",
      revision: 4,
      status: "complete",
      scope: "project",
    },
    second = { ...first, report_id: id(48), title: "Synthèse" };
  const bus = service({
    queries: { GetReportSnapshot: q(second), CompareReports: q({ entries: [] }) },
  });
  render(
    <View>
      <ReportComparison
        reports={decodeReportChoices({ items: [first, second] })}
        reportId={first.report_id}
        projectName="Papier"
        projectId={project}
        leftSnapshot={decodeReportSnapshot(first)}
        transport={bus}
        attempt={0}
      />
    </View>,
  );
  const label = "report-comparison-disclosure-comparer-avec-un-autre-rappo";
  await click("report-compare-previous");
  expect(el(label).parentElement).toHaveClass("ovpt-disclosure");
  expect(el(label).closest("details")?.open).toBe(true);
  await click(label);
  await waitFor(() => {
    expect(el(label).closest("details")?.open).toBe(false);
  });
  await click(label);
  await waitFor(() => {
    expect(el(label).closest("details")?.open).toBe(true);
  });
  expect(new URL(location.href).searchParams.get("compareReport")).toBe(second.report_id);
  expect(bus.queries("CompareReports").map((x) => x.request.payload)).toEqual([
    { left_report_id: first.report_id, right_report_id: second.report_id },
  ]);
});
it("FC09 Une tâche dont la première révision est en cours de chargement peut être corrigée à la main sans perte de la version saisie", async () => {
  const bus = service(),
    cmd = mock();
  render(
    <View>
      <AgentCreationForm
        transport={bus}
        projectId={project}
        mission={m}
        command={cmd}
        attempt={0}
      />
    </View>,
  );
  await settle();
  await click(title);
  bus.hold("SearchEvents");
  await edit(keyField, id(48));
  expect(el(task)).toBeDisabled();
  await edit(revision, "7");
  expect(el(task)).toBeEnabled();
  await act(() => bus.release("SearchEvents"));
  expect(el(revision)).toHaveValue(7);
  await click(task);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload?.task_revision).toBe(7);
});
it("FC10 Le passage à une autre tâche invalide une révision manuellement saisie", async () => {
  const bus = service(),
    cmd = mock();
  render(
    <View>
      <AgentCreationForm
        transport={bus}
        projectId={project}
        mission={m}
        command={cmd}
        attempt={0}
      />
    </View>,
  );
  await settle();
  await click(title);
  await edit(keyField, id(48));
  await edit(revision, "7");
  expect(el(task)).toBeEnabled();
  await edit(keyField, id(49));
  expect(el(revision)).toHaveValue(null);
  expect(el(task)).toBeDisabled();
  expect(cmd.submit).not.toHaveBeenCalled();
});
