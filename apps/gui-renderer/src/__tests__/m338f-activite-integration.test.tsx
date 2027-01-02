// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

import type { WorktreeRow } from "../spaces/WorkspaceIntegration";
const hash = (x: string) => ({ format: "sha1" as const, hex: x.repeat(40) });
const main: WorktreeRow = {
  path: "/workspace/source",
  worktreeId: null,
  headOid: hash("a"),
  branchRef: "refs/heads/main",
  dirty: "clean",
  ownership: "external",
};
const topic: WorktreeRow = {
  path: "/workspace/topic",
  worktreeId: id(60),
  headOid: hash("b"),
  branchRef: "refs/heads/topic",
  dirty: "clean",
  ownership: "managed",
};
const release: WorktreeRow = {
  ...main,
  path: "/workspace/livraison",
  headOid: hash("c"),
  branchRef: "refs/heads/livraison",
};
const run = (n: number, name: string) => ({
  run_id: id(n),
  mission_id: id(n + 10),
  workflow_version_id: name,
  state: "running",
  purpose: "operational",
  started_at_ms: 1796423798535 + n,
});
const jobs = [
  { mission_id: id(41), title: "Notes", state: "active" },
  { mission_id: id(42), title: "Bilan", state: "active" },
];
const prep = "workspace-integration-btn-preparer-l-integration",
  publish = "workspace-integration-btn-publier-l-integration",
  quick = "workspace-integrate-one-click",
  retire = "workspace-integrate-retire-after";
const prepared = (cmd: GuiCommandInput): CommandReceipt => ({
  ...ack(cmd),
  result_ref: "integration-candidate:" + id(67),
  new_revision: 6,
});
const unfold = async (id: string) => {
  const entry = await key(id);
  const parents = [];
  let d = entry.closest("details");
  while (d) {
    parents.unshift(d);
    d = d.parentElement?.closest("details") ?? null;
  }
  for (const box of parents) if (!box.open) fireEvent.click(must(box.querySelector("summary")));
  expect(entry).toBeVisible();
};

import { WorkspaceIntegration } from "../spaces/WorkspaceIntegration";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const manualVersion = "workspace-integration-input-item-l530",
  chooseRun = "workspace-integration-field-execution-du-workflow",
  manualToggle = "workspace-integration-btn-choisir-dans-la-liste-des-ex",
  identifier = "workspace-integration-input-item-l470",
  branch = "workspace-integration-field-branche-cible";
const baseQueries = {
  ListRuns: q({ items: [run(31, "Notes"), run(32, "Bilan")] }),
  ListMissions: q({ items: jobs }),
  ReadPolicySummary: q({ project_policy: { policy_version: "v8" } }),
  GetRun: q(run(31, "Notes")),
};
const baseCommands = { PrepareIntegration: prepared, PublishIntegration: ack, RetireWorktree: ack };
async function setup(config: FixtureConfig = {}, multi = true) {
  const bus = new FixtureTransport({
    queries: { ...baseQueries, ...config.queries },
    commands: { ...baseCommands, ...config.commands },
  });
  const change = vi.fn(),
    candidate = vi.fn();
  const view = (workspace: boolean, tick = 0) => (
    <View workspace={workspace}>
      <WorkspaceIntegration
        transport={bus}
        activeProject={project}
        activeRepoId="atlas"
        source={topic}
        worktrees={[main, topic, release]}
        attempt={tick}
        defaultBranch="main"
        onChange={change}
        onPrepared={candidate}
      />
    </View>
  );
  const ui = render(view(multi));
  await settle();
  await unfold(prep);
  return {
    bus,
    change,
    candidate,
    refresh: async (workspace: boolean, tick: number) => {
      ui.rerender(view(workspace, tick));
      await settle();
    },
    leave: () => {
      ui.unmount();
    },
  };
}
it("FI01 En vue par espace la version manuelle reste saisissable et est transmise avec le bon candidat", async () => {
  const { bus, candidate } = await setup();
  expect(el(manualVersion)).toBeVisible();
  expect(el(prep)).toBeDisabled();
  await edit(manualVersion, "   ");
  expect(el(prep)).toBeDisabled();
  await edit(manualVersion, "  v23  ");
  await pick(chooseRun, /Notes/);
  await click(prep);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    mission_id: id(41),
    workflow_run_id: id(31),
    policy_version: "v23",
  });
  expect(candidate).toHaveBeenCalledWith(id(67));
  await click(publish);
  expect(bus.commands("PublishIntegration")[0]?.request).toMatchObject({
    aggregate_id: id(67),
    expected_revision: 6,
    payload: { target_ref: main.branchRef },
  });
});
it("FI02 La vue ordinaire propose la version retournée et la vue par espace la redemande explicitement", async () => {
  const { bus, refresh } = await setup({}, false);
  expect(has(manualVersion)).toBeNull();
  await click(prep);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload.policy_version).toBe("v8");
  await refresh(true, 1);
  expect(el(manualVersion)).toHaveValue("");
  expect(el(prep)).toBeDisabled();
  expect(has(publish)).toBeNull();
  await edit(manualVersion, "v9");
  await click(prep);
  expect(bus.commands("PrepareIntegration")[1]?.request.payload.policy_version).toBe("v9");
});
it("FI03 Le choix de retrait reste modifiable au clavier et sa désactivation retire toute demande de retrait simulée", async () => {
  const { bus } = await setup();
  await edit(manualVersion, "v1");
  const box = el(retire);
  expect(box).toHaveClass("ovpt-ui-checkbox-control");
  box.focus();
  const user = userEvent.setup();
  await user.keyboard(" ");
  expect(box).toBeChecked();
  await user.keyboard(" ");
  expect(box).not.toBeChecked();
  await click(quick);
  expect(bus.commands("PublishIntegration")).toHaveLength(1);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
it("FI04 Le changement de version invalide le candidat précédent jusqu’à rétablissement du même couple", async () => {
  await setup();
  await edit(manualVersion, "v6");
  await click(prep);
  expect(el(publish)).toBeEnabled();
  await edit(manualVersion, "v7");
  expect(has(publish)).toBeNull();
  await edit(manualVersion, "v6");
  expect(el(publish)).toBeEnabled();
});
it("FI05 Une préparation en vol interrompue par le démontage ne publie ni ne retire", async () => {
  const { bus, leave } = await setup();
  await edit(manualVersion, "v2");
  bus.hold("PrepareIntegration");
  await click(retire);
  await click(quick);
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
  leave();
  await act(() => bus.release("PrepareIntegration"));
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
it("FI06 Un reçu de préparation d’une autre commande ne doit pas déclencher la publication", async () => {
  const { bus } = await setup({
    commands: { PrepareIntegration: (c) => ({ ...prepared(c), command_id: id(101) }) },
  });
  await edit(manualVersion, "v2");
  await click(retire);
  await click(quick);
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
  expect(has(publish)).toBeNull();
});
it("FI07 Une référence de candidat vide ne doit déclencher aucune publication automatique", async () => {
  const { bus } = await setup({
    commands: {
      PrepareIntegration: (c) => ({ ...prepared(c), result_ref: "integration-candidate:" }),
    },
  });
  await edit(manualVersion, "v2");
  await click(quick);
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
});
it("FI08 Une référence de candidat vide ne doit pas rendre le bouton de publication manuelle exploitable", async () => {
  const { bus, candidate } = await setup({
    commands: {
      PrepareIntegration: (c) => ({ ...prepared(c), result_ref: "integration-candidate:" }),
    },
  });
  await edit(manualVersion, "v2");
  await click(prep);
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
  expect(candidate).not.toHaveBeenCalledWith("");
  expect(has(publish)).toBeNull();
});
it("FI09 Une réponse GetRun portant un autre identifiant ne doit pas substituer sa mission à la cible saisie", async () => {
  const { bus } = await setup({ queries: { GetRun: q(run(32, "Autre exécution")) } });
  await edit(manualVersion, "v3");
  await click(manualToggle);
  await edit(identifier, id(31));
  expect(bus.queries("GetRun")[0]?.request.payload.run_id).toBe(id(31));
  await act(async () => {
    fireEvent.click(el(prep));
    await Promise.resolve();
  });
  expect(
    bus
      .commands("PrepareIntegration")
      .map((x) => [x.request.payload.workflow_run_id, x.request.payload.mission_id]),
  ).not.toContainEqual([id(31), id(42)]);
});
it("FI10 Une réponse GetRun concordante assure la même association que le catalogue", async () => {
  const { bus } = await setup();
  await edit(manualVersion, "v3");
  await click(manualToggle);
  await edit(identifier, id(31));
  expect(el("integration-resolved-mission")).toHaveTextContent(id(41));
  await click(prep);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    workflow_run_id: id(31),
    mission_id: id(41),
  });
});
it("FI11 Une modification de cible pendant la préparation rend l’ancienne publication indisponible dans la nouvelle vue", async () => {
  const { bus } = await setup();
  await edit(manualVersion, "v2");
  bus.hold("PrepareIntegration");
  await click(prep);
  await pick(branch, /livraison/);
  await act(() => bus.release("PrepareIntegration"));
  expect(has(publish)).toBeNull();
  expect(bus.commands("PrepareIntegration")[0]?.request.payload.target_ref).toBe(main.branchRef);
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
});
it("FI12 Une nouvelle tentative après refus temporel est réservée à la même opération", async () => {
  const { bus } = await setup({
    commands: {
      PrepareIntegration: () => {
        throw Object.assign(new Error("Service indisponible"), {
          code: "Busy",
          retry_class: "after_backoff",
        });
      },
    },
  });
  await edit(manualVersion, "v2");
  await click(prep);
  expect(el(prep)).toBeDisabled();
  expect(el(quick)).toBeDisabled();
  expect(has(publish)).toBeNull();
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
});
function inventory(w: WorktreeRow) {
  return {
    path: w.path,
    worktree_id: w.worktreeId,
    branch_ref: w.branchRef,
    head_oid: w.headOid,
    ownership: w.ownership,
    dirty: w.dirty,
  };
}
async function workbench() {
  const bus = new FixtureTransport({
    queries: {
      ...baseQueries,
      ListProjects: q([
        {
          project_id: project,
          name: "Papeterie",
          repositories: [{ repo_id: "atlas", root_path: main.path, default_branch: "main" }],
        },
      ]),
      ListWorkspaces: q({
        items: [
          {
            workspace_id: id(103),
            kind: "git_worktree",
            root_path: topic.path,
            repo_id: "atlas",
            worktree_id: topic.worktreeId,
            status: "active",
          },
        ],
      }),
      ListWorktrees: q({
        object_format: "sha1",
        coverage: { status: "complete" },
        items: [inventory(topic), inventory(main)],
      }),
      GetWorktree: q({
        worktree_id: topic.worktreeId,
        repo_id: "atlas",
        canonical_path: topic.path,
        branch_ref: topic.branchRef,
        head_oid: topic.headOid,
        dirty: false,
        state: "active",
        revision: 4,
      }),
      GetWorkspaceDiff: q({}),
    },
    commands: baseCommands,
  });
  render(
    <View workspace={false}>
      <WorkspacesSpace transport={bus} />
    </View>,
  );
  await settle();
  expect(bus.queries("GetWorktree")[0]?.request.payload.worktree_id).toBe(topic.worktreeId);
  return bus;
}
it("FI13 Le retrait manuel reprend la version 4 lue sur la fiche", async () => {
  const bus = await workbench();
  const drop = "workspaces-btn-retirer-cette-copie";
  await unfold(drop);
  await click(drop);
  await userEvent
    .setup()
    .click(within(el("worktree-retire-confirm-dialog")).getByRole("button", { name: /Confirmer/ }));
  expect(bus.commands("RetireWorktree")[0]?.request).toMatchObject({
    aggregate_id: topic.worktreeId,
    expected_revision: 4,
  });
});
it("FI14 Le retrait automatique doit reprendre la même version 4 que le retrait manuel de cette copie", async () => {
  const bus = await workbench();
  await unfold(quick);
  await click(retire);
  await click(quick);
  await settle();
  expect(bus.commands("PublishIntegration")[0]?.request.aggregate_id).toBe(id(67));
  expect(bus.commands("RetireWorktree")).toHaveLength(1);
  expect(bus.commands("RetireWorktree")[0]?.request).toMatchObject({
    aggregate_id: topic.worktreeId,
    expected_revision: 4,
  });
});
