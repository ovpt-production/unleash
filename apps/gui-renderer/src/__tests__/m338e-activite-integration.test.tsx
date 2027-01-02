// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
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
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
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

import type { WorktreeRow } from "../spaces/WorkspaceIntegration";
import { WorkspaceIntegration } from "../spaces/WorkspaceIntegration";
import type { FixtureConfig } from "../test/fixtureTransport";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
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
const P = "workspace-integration-",
  field = P + "field-",
  flow = field + "execution-du-workflow",
  branch = field + "branche-cible",
  strategy = field + "strategie-d-integration",
  manual = P + "btn-choisir-dans-la-liste-des-ex",
  hex = P + "input-invalide",
  runInput = P + "input-item-l470",
  projectMission = field + "mission-de-l-execution",
  missionInput = P + "input-item-l506",
  policy = P + "input-item-l530";
async function fixture({
  config = {},
  target = true,
  noRun = false,
  empty = false,
  retry = false,
}: {
  config?: FixtureConfig;
  target?: boolean;
  noRun?: boolean;
  empty?: boolean;
  retry?: boolean;
} = {}) {
  const change = vi.fn(),
    candidate = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListRuns: () => {
        if (retry) {
          retry = false;
          fail();
        }
        return q({
          items: noRun
            ? []
            : [run(31, "Notes"), run(32, "Bilan"), { ...run(33, "Ancien"), state: "completed" }],
        });
      },
      ListMissions: q({ items: empty ? [] : jobs }),
      ReadPolicySummary: q(empty ? {} : { project_policy: { policy_version: "v8" } }),
      GetRun: q({ run_id: id(30), mission_id: id(42), state: "running" }),
      ...config.queries,
    },
    commands: {
      PrepareIntegration: prepared,
      PublishIntegration: ack,
      RetireWorktree: ack,
      ...config.commands,
    },
  });
  render(
    <WorkspaceIntegration
      transport={bus}
      activeProject={project}
      activeRepoId="atlas"
      source={topic}
      worktrees={target ? [main, topic, release] : [topic]}
      defaultBranch="main"
      attempt={0}
      onChange={change}
      onPrepared={candidate}
    />,
  );
  await settle();
  await unfold(prep);
  return { bus, candidate, change };
}
it("WI01 [260,261,263,264,273,274] Relecture, sélection de l’exécution et de la branche, préparation puis publication sur la bonne révision", async () => {
  const { bus, candidate, change } = await fixture({ retry: true });
  expect(el("integration-reads-error")).toBeVisible();
  await click(P + "btn-reessayer-la-lecture");
  await settle();
  expect(bus.queries("ListRuns")).toHaveLength(2);
  expect(has("integration-reads-error")).toBeNull();
  await pick(flow, /Notes/);
  await pick(branch, /livraison/);
  await pick(strategy, /Rebasage/);
  await click(prep);
  await settle();
  expect(bus.commands("PrepareIntegration")[0]?.request).toMatchObject({
    project_id: project,
    payload: {
      repo_id: "atlas",
      mission_id: id(41),
      workflow_run_id: id(31),
      policy_version: "v8",
      strategy: "rebase_then_ff",
      target_ref: "refs/heads/livraison",
      expected_target_oid: hash("c"),
      source_oid: hash("b"),
    },
  });
  expect(candidate).toHaveBeenCalledWith(id(67));
  await click(publish);
  await settle();
  expect(bus.commands("PublishIntegration")[0]?.request).toMatchObject({
    aggregate_id: id(67),
    expected_revision: 6,
    payload: { target_ref: "refs/heads/livraison" },
  });
  expect(has(publish)).toBeNull();
  expect(change).toHaveBeenCalledTimes(2);
});
it("WI02 [262,266] Rechercher l’exécution hors liste, vérifier sa mission et retrouver le sélecteur", async () => {
  const { bus } = await fixture();
  await click(manual);
  expect(has(flow + "-toggle")).toBeNull();
  type(runInput, id(30));
  await settle();
  expect(el(runInput)).toHaveValue(id(30));
  expect(bus.queries("GetRun")[0]?.request.payload.run_id).toBe(id(30));
  expect(el("integration-resolved-mission")).toHaveTextContent(id(42));
  await click(manual);
  expect(has(runInput)).toBeNull();
  await pick(flow, /Notes/);
  expect(el(prep)).toBeEnabled();
});
it("WI03 [265,267] Après une lecture sans mission rattachée, renseignement depuis les missions du projet et validation du format proposé", async () => {
  const { bus } = await fixture({
    target: false,
    noRun: true,
    config: { queries: { GetRun: q({}) } },
  });
  type(runInput, id(30));
  await settle();
  await pick(projectMission, /Bilan/);
  for (const wrong of ["bad", "h".repeat(40), "a".repeat(41)]) {
    type(hex, wrong);
    expect(el(hex)).toHaveAttribute("aria-invalid", "true");
    expect(el(prep)).toBeDisabled();
  }
  type(hex, hash("e").hex);
  expect(has("integration-oid-error")).toBeNull();
  await click(prep);
  await settle();
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    expected_target_oid: hash("e"),
    mission_id: id(42),
    workflow_run_id: id(30),
  });
});
it("WI04 [268,269] Au démarrage, identifiants manuels et version manuelle requis dans la commande", async () => {
  const { bus } = await fixture({
    noRun: true,
    empty: true,
    config: { queries: { GetRun: q({}) } },
  });
  type(runInput, id(30));
  await settle();
  type(missionInput, "court");
  expect(el(missionInput)).toHaveAttribute("aria-invalid", "true");
  expect(el(prep)).toBeDisabled();
  type(missionInput, id(49));
  expect(el(missionInput)).toHaveValue(id(49));
  expect(el(prep)).toBeDisabled();
  type(policy, "  v2  ");
  expect(el(policy)).toHaveValue("  v2  ");
  await click(prep);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    mission_id: id(49),
    policy_version: "v2",
    workflow_run_id: id(30),
  });
});
it("WI05 [270,271,272] Enchaînement conditionnel préparer, publier et retirer avec la valeur technique modifiée", async () => {
  const order: string[] = [];
  const { bus } = await fixture({
    config: {
      commands: {
        PrepareIntegration: (c) => {
          order.push("prep");
          return prepared(c);
        },
        PublishIntegration: (c) => {
          order.push("pub");
          return ack(c);
        },
        RetireWorktree: (c) => {
          order.push("retire");
          return ack(c);
        },
      },
    },
  });
  await unfold(hex + "-2");
  type(hex + "-2", "de");
  expect(el(quick)).toBeDisabled();
  type(hex + "-2", hash("f").hex);
  expect(el(hex + "-2")).toHaveValue(hash("f").hex);
  await click(retire);
  expect(el(retire)).toBeChecked();
  await click(quick);
  await settle();
  expect(order).toEqual(["prep", "pub", "retire"]);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    expected_target_oid: hash("f"),
    mission_id: id(42),
    workflow_run_id: id(32),
  });
  expect(bus.commands("PublishIntegration")[0]?.request).toMatchObject({
    aggregate_id: id(67),
    expected_revision: 6,
  });
  expect(bus.commands("RetireWorktree")[0]?.request).toMatchObject({
    aggregate_id: topic.worktreeId,
    payload: { worktree_id: topic.worktreeId },
  });
});
it("WI06 [] Un changement de cible masque la publication jusqu’au rétablissement exact de la sélection", async () => {
  await fixture();
  await click(prep);
  await settle();
  expect(el(publish)).toBeEnabled();
  await pick(branch, /livraison/);
  expect(has(publish)).toBeNull();
  await pick(branch, /main/);
  expect(el(publish)).toBeEnabled();
});
it("WI07 [] Une publication refusée ne retire aucune copie", async () => {
  const { bus } = await fixture({
    config: { commands: { PublishIntegration: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(retire);
  await click(quick);
  await settle();
  expect(bus.commands("PublishIntegration")).toHaveLength(1);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
it("WI08 [] Tant que la publication reste acceptée sans achèvement la copie doit rester disponible", async () => {
  const { bus } = await fixture({
    config: {
      commands: {
        PublishIntegration: (c) => ({ ...ack(c), state: "accepted", operation_id: id(72) }),
      },
    },
  });
  await click(retire);
  await click(quick);
  await settle();
  expect(bus.commands("PublishIntegration")).toHaveLength(1);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
it("WI09 [] La préparation en attente ne doit pas rendre le bouton Publier utilisable prématurément", async () => {
  const { bus } = await fixture({
    config: {
      commands: {
        PrepareIntegration: (c) => ({ ...prepared(c), state: "accepted", operation_id: id(71) }),
      },
    },
  });
  await click(quick);
  await settle();
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
  if (has(publish) && !el(publish).hasAttribute("disabled")) await click(publish);
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
});
it("WI10 [] Tant que GetRun est en vol on ne doit pas pouvoir préparer avec une mission implicite erronée", async () => {
  let release!: (v: ReturnType<typeof q>) => void;
  const pending = new Promise<ReturnType<typeof q>>((resolve) => {
    release = resolve;
  });
  const { bus } = await fixture({ noRun: true, config: { queries: { GetRun: () => pending } } });
  type(runInput, id(39));
  await settle();
  expect(el(P + "alert-recherche-de-la-mission-asso")).toBeVisible();
  await act(async () => {
    fireEvent.click(el(prep));
    await Promise.resolve();
  });
  await settle();
  await act(async () => {
    release(q({ run_id: id(39), mission_id: id(42), state: "running" }));
    await pending;
  });
  expect(el("integration-resolved-mission")).toHaveTextContent(id(42));
  expect(bus.commands("PrepareIntegration")).toHaveLength(0);
});
it("WI11 [] Une exécution terminée n’est pas opérationnelle même retrouvée par identifiant manuel", async () => {
  const { bus } = await fixture({
    config: { queries: { GetRun: q({ ...run(33, "Ancien"), state: "completed" }) } },
  });
  const user = userEvent.setup();
  await user.click(el(flow + "-toggle"));
  expect(screen.queryByRole("option", { name: /Ancien/ })).toBeNull();
  await user.keyboard("{Escape}");
  await click(manual);
  type(runInput, id(33));
  await settle();
  expect(bus.queries("GetRun")[0]?.request.payload.run_id).toBe(id(33));
  await act(async () => {
    fireEvent.click(el(prep));
    await Promise.resolve();
  });
  expect(bus.commands("PrepareIntegration")).toHaveLength(0);
});
it("WI12 [] Une nouvelle exécution ciblée doit reprendre la mission correspondante après résolution", async () => {
  const { bus } = await fixture({ noRun: true });
  type(runInput, id(30));
  await settle();
  expect(el("integration-resolved-mission")).toHaveTextContent(id(42));
  await click(prep);
  expect(bus.commands("PrepareIntegration")[0]?.request.payload).toMatchObject({
    workflow_run_id: id(30),
    mission_id: id(42),
  });
});
it("WI13 [] La préparation en échec ne publie ni ne retire aucune copie", async () => {
  const { bus } = await fixture({
    config: { commands: { PrepareIntegration: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(retire);
  await click(quick);
  await settle();
  expect(bus.commands("PrepareIntegration")).toHaveLength(1);
  expect(bus.commands("PublishIntegration")).toHaveLength(0);
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
