// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  otherProject = id(2);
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

import type { ReactNode } from "react";
import { RuntimeContext, useRuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
const persistent = {
  workspace_id: id(50),
  tenant_id: id(51),
  label: "Papier",
  return_url: null,
  guardport_mode: "broker_only" as const,
  c14_relay_configured: false,
  model_profile_id: null,
  allow_local_api_keys: false,
  data_workspace_slug: "papier",
  workspace_dir: "/workspace/papier",
};
function Context({ children, managed = true }: { children: ReactNode; managed?: boolean }) {
  const runtime = useRuntimeContext();
  const remote = {
    workspace_dir: persistent.workspace_dir,
    persistent_workspace: persistent,
    k8s_managed_workspace: true,
    storage_limit_mib: 20,
    storage_used_bytes: 1048576,
    read_only: false,
    remote_mode: true,
  };
  return managed ? (
    <RuntimeContext.Provider
      value={{
        ...runtime,
        runtimeMode: "web",
        remoteSession: remote as RuntimeContextValue["remoteSession"],
        persistentWorkspace: persistent,
      }}
    >
      {children}
    </RuntimeContext.Provider>
  ) : (
    <>{children}</>
  );
}
const src = {
  kind: "directory",
  path_or_uri: "/workspace/papier",
  label: "Atelier",
  read_only: true,
};
const proj = (revision = 7) => ({
  project_id: project,
  name: "Papeterie",
  description: "Archives",
  weight: 1,
  primary_root_path: "/workspace/source",
  repositories: [{ root_path: "/workspace/atelier" }],
  sources: [src],
  revision,
});
const doc = (root_path = src.path_or_uri) => ({
  workspace_id: id(50),
  project_id: project,
  root_path,
  status: "active",
  repo_id: "atlas",
  worktree_id: null,
});

import { NavigationTargetContext } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import type { WorktreeRow } from "../spaces/WorkspaceIntegration";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import type { FixtureConfig } from "../test/fixtureTransport";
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
  publish = "workspace-integration-btn-publier-l-integration";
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
const P = "workspaces-btn-",
  add = P + "ajouter-un-espace-de-travail",
  refresh = P + "actualiser-les-espaces",
  next = P + "page-suivante",
  prev = P + "page-precedente",
  first = P + "premiere-page",
  select = "workspaces-field-copie-de-travail",
  drop = P + "retirer-cette-copie",
  dialog = "worktree-retire-confirm-dialog";
const inline = "workspace-inline-",
  attach = P + "item-l1060",
  clone = P + "item-l1069",
  repo = inline + "clone-url",
  ref = inline + "clone-branch",
  send = inline + "clone-submit",
  status = inline + "clone-status",
  meter = P + "actualiser-la-mesure",
  gauge = "persistent-workspace-storage-gauge";
const W1 = { ...doc(), kind: "directory" },
  W2 = {
    ...doc(topic.path),
    workspace_id: id(53),
    worktree_id: topic.worktreeId,
    kind: "git_worktree",
  };
const worktree = (x: WorktreeRow) => ({
  path: x.path,
  worktree_id: x.worktreeId,
  branch_ref: x.branchRef,
  head_oid: x.headOid,
  ownership: x.ownership,
  dirty: x.dirty,
});
const repoUrl = "https://git.example.test/atelier/notes.git";
const params = () => new URL(location.href).searchParams;
async function mount({
  managed = false,
  noProject = false,
  empty = false,
  requested = false,
  deep = "",
  issue = "",
  config = {},
}: {
  managed?: boolean;
  noProject?: boolean;
  empty?: boolean;
  requested?: boolean;
  deep?: string;
  issue?: string;
  config?: FixtureConfig;
} = {}) {
  function retry(k: string) {
    if (issue === k) {
      issue = "";
      fail();
    }
  }
  const meterRead = vi.fn(async () => {
    await Promise.resolve();
    retry("meter");
    return new Response(
      JSON.stringify({
        workspace_dir: persistent.workspace_dir,
        storage_limit_mib: 20,
        storage_used_bytes: 10485760,
      }),
      { status: 200 },
    );
  });
  vi.stubGlobal("fetch", meterRead);
  const set = vi.fn(),
    consume = vi.fn(),
    choose = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q(
        noProject
          ? []
          : [
              {
                project_id: project,
                name: "Papeterie",
                repositories: [{ repo_id: "atlas", root_path: main.path, default_branch: "main" }],
              },
            ],
      ),
      GetProject: q(proj()),
      GetWorkspace: ({ payload }) => {
        retry("direct");
        return q({ ...doc(), workspace_id: payload.workspace_id });
      },
      ListWorkspaces: ({ payload }) => {
        retry(payload.opaque_cursor ? "page" : "list");
        return q(
          empty
            ? { items: [] }
            : payload.opaque_cursor
              ? {
                  items: [
                    { ...doc("/workspace/edition"), workspace_id: id(54), kind: "directory" },
                  ],
                }
              : { items: [W1, W2], next_cursor: "deux" },
        );
      },
      ListWorktrees: () => {
        retry("trees");
        return q({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [worktree(topic), worktree(main)],
        });
      },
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
      ListRuns: q({ items: [run(31, "Notes")] }),
      ListMissions: q(jobs),
      ReadPolicySummary: q({ project_policy: { policy_version: "v8" } }),
      ...config.queries,
    },
    commands: {
      ReviseProject: (c) => ({ ...ack(c), result_ref: "workspace:" + id(50) }),
      PublishIntegration: ack,
      PrepareIntegration: prepared,
      RetireWorktree: ack,
      DeclareWorkIntent: ack,
      ...config.commands,
    },
  });
  history.replaceState(null, "", "/?autre=ok" + deep);
  render(
    <Context managed={managed}>
      <button data-testid="shell-context-trigger" onClick={choose}>
        Choix
      </button>
      <ProjectContext.Provider
        value={{
          projectId: noProject ? null : project,
          setProjectId: vi.fn(),
          workspace:
            managed && !noProject
              ? {
                  id: id(53),
                  rootPath: topic.path,
                  repoId: "atlas",
                  worktreeId: topic.worktreeId,
                  projectId: project,
                }
              : null,
          setWorkspace: set,
        }}
      >
        <NavigationTargetContext.Provider
          value={requested ? { kind: "workspace", projectId: project, id: id(55), nonce: 2 } : null}
        >
          <WorkspacesSpace transport={bus} onConsumeCreateRequest={consume} />
        </NavigationTargetContext.Provider>
      </ProjectContext.Provider>
    </Context>,
  );
  await settle();
  return { set, bus, consume, choose, meterRead };
}
it("WS01 [275,276,288] Actualiser, adopter un espace et transmettre la sélection à la barre du projet", async () => {
  const { set, bus, consume } = await mount();
  const start = bus.queries("ListWorkspaces").length;
  await click(refresh);
  await settle();
  expect(bus.queries("ListWorkspaces").length).toBeGreaterThan(start);
  await click(add);
  await pick("workspace-add-form-field-chemin-du-dossier", /papier/);
  const n = bus.queries("ListWorkspaces").length;
  await click("workspace-add-form-btn-enregistrer-cet-espace");
  await settle();
  expect(set).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: project, id: id(50), rootPath: src.path_or_uri }),
  );
  expect(bus.queries("ListWorkspaces").length).toBeGreaterThan(n);
  await click("workspace-add-form-btn-close-2");
  expect(consume).toHaveBeenCalledOnce();
  expect(has("workspace-add-form-btn-close-2")).toBeNull();
});
it("WS02 [277] La cible distante peut être relancée après une lecture interrompue", async () => {
  const { set, bus } = await mount({ requested: true, issue: "direct" });
  expect(el("workspace-nav-target-unavailable")).toBeVisible();
  await click(P + "reessayer-la-selection");
  await settle();
  expect(has("workspace-nav-target-unavailable")).toBeNull();
  expect(bus.queries("GetWorkspace").map((x) => x.request.payload.workspace_id)).toEqual([
    id(55),
    id(55),
  ]);
  expect(set).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: id(55), projectId: project, rootPath: src.path_or_uri }),
  );
});
it("WS03 [278,279] Après erreur de jauge, la nouvelle mesure et le retour visent le dossier persistant", async () => {
  const { set, meterRead } = await mount({ managed: true, issue: "meter" });
  expect(within(el(gauge)).getByRole("progressbar")).toHaveAttribute("value", "1");
  await click(meter);
  expect(await key("workspaces-alert-item-l1050")).toBeVisible();
  await click(meter);
  await settle();
  expect(meterRead).toHaveBeenCalledTimes(2);
  expect(within(el(gauge)).getByRole("progressbar")).toHaveAttribute("value", "10");
  expect(has("workspaces-alert-item-l1050")).toBeNull();
  await click(P + "revenir-au-dossier-persistan");
  expect(set).toHaveBeenCalledWith(
    expect.objectContaining({ id: id(50), projectId: project, rootPath: src.path_or_uri }),
  );
});
it("WS04 [280,282,283] Le sélecteur affiche les noms des deux documents en mémoire avant l’ouverture du chat", async () => {
  const { meterRead } = await mount({ managed: true });
  await click(attach);
  expect(el("workspace-quick-import-guide")).toBeVisible();
  const files = [new File(["à"], "lettre é.txt"), new File(["b"], "devis.txt")];
  fireEvent.change(el(inline + "import-input"), { target: { files } });
  await settle();
  expect(el(inline + "import-status")).toHaveTextContent("lettre é.txt, devis.txt");
  expect(meterRead).toHaveBeenCalledOnce();
  const pop = vi.fn();
  window.addEventListener("popstate", pop, { once: true });
  await click(P + "ouvrir-le-chat-pour-deposer");
  expect(pop).toHaveBeenCalledOnce();
  expect(location.pathname).toMatch(/chat/);
});
it("WS05 [281,284,285,286,287] La demande de clonage est interceptée en mémoire avec branche et dossier du projet", async () => {
  const { bus } = await mount({ managed: true });
  await click(attach);
  await click(clone);
  expect(has("workspace-quick-import-guide")).toBeNull();
  expect(el(inline + "clone-form")).toBeVisible();
  type(repo, "notes");
  fireEvent.submit(el(inline + "clone-form"));
  expect(el(status)).toHaveAttribute("role", "alert");
  expect(bus.commands("DeclareWorkIntent")).toHaveLength(0);
  type(repo, repoUrl);
  expect(has(status)).toBeNull();
  expect(el(repo)).toHaveValue(repoUrl);
  type(ref, "  livraison  ");
  expect(el(ref)).toHaveValue("  livraison  ");
  await click(send);
  await settle();
  expect(bus.commands("DeclareWorkIntent")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: project,
    payload: {
      kind: "git_clone",
      root_path: persistent.workspace_dir + "/notes",
      remote_url: repoUrl,
      branch: "livraison",
    },
  });
  expect(el(status)).toHaveTextContent(repoUrl);
  await click(clone);
  expect(has(inline + "clone-form")).toBeNull();
});
it("WS06 [289] Au démarrage, choisir un projet appelle le sélecteur de la barre et lui redonne le focus", async () => {
  const { choose } = await mount({ noProject: true });
  await click("workspaces-empty-choose-project");
  expect(choose).toHaveBeenCalledOnce();
  expect(el("shell-context-trigger")).toHaveFocus();
});
it("WS07 [290,291] Relecture de la liste après panne puis ajout depuis la vue vide", async () => {
  const { bus } = await mount({ empty: true, issue: "list" });
  await click("workspaces-query-item-l1286-retry");
  await click(add + "-2");
  expect(await key("workspace-add-form-field-chemin-du-dossier-input")).toBeVisible();
  expect(bus.queries("ListWorkspaces")).toHaveLength(2);
  expect(bus.queries("GetProject")[0]?.request.project_id).toBe(project);
});
it("WS08 [292,293,294,295] Aller et retour, première page explicite et choix de la deuxième ligne", async () => {
  const { bus, set } = await mount();
  for (const control of [prev, first]) {
    await click(next);
    await settle();
    expect(bus.queries("ListWorkspaces").at(-1)?.request.payload.opaque_cursor).toBe("deux");
    expect(screen.getByText("edition", { selector: "strong" })).toBeVisible();
    await click(control);
    await settle();
    expect(bus.queries("ListWorkspaces").at(-1)?.request.payload.opaque_cursor).toBeUndefined();
    expect(has(prev)).toBeNull();
  }
  fireEvent.click(must(screen.getAllByTestId(P + "item-l1368")[1]));
  expect(set).toHaveBeenCalledWith(
    expect.objectContaining({ id: id(53), worktreeId: id(60), rootPath: topic.path }),
  );
});
it("WS09 [296] Page en échec, récupération de la première sans réutiliser le curseur", async () => {
  const { bus } = await mount({ issue: "page" });
  await click(next);
  await click(P + "revenir-a-la-premiere-page-d");
  await settle();
  expect(bus.queries("ListWorkspaces").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "deux",
    undefined,
  ]);
  expect(el(next)).toBeVisible();
  expect(has(prev)).toBeNull();
});
it("WS10 [297,298] Réessai puis sélection distincte d’une copie externe et d’une copie gérée", async () => {
  const { bus } = await mount({ issue: "trees" });
  await click("workspaces-query-item-l1471-retry");
  await settle();
  expect(bus.queries("ListWorktrees")).toHaveLength(2);
  await pick(select, /main/);
  expect(params().get("worktree")).toBe(main.path);
  expect(has(drop)).toBeNull();
  await pick(select, /topic/);
  expect(params().get("worktree")).toBe(topic.path);
  expect(bus.queries("GetWorktree").at(-1)?.request.payload.worktree_id).toBe(topic.worktreeId);
});
it("WS11 [299] Un chemin absent reste signalé jusqu’à abandon explicite puis le choix est disponible", async () => {
  await mount({ deep: "&worktree=" + encodeURIComponent("/workspace/manquant") });
  expect(el("missing-worktree-alert")).toHaveTextContent("/workspace/manquant");
  await click(P + "choisir-une-autre-copie-disp");
  expect(has("missing-worktree-alert")).toBeNull();
  expect(params().get("worktree")).toBeNull();
  expect(params().get("autre")).toBe("ok");
  expect(el(select + "-input")).toHaveValue("topic");
});
it("WS12 [300] Une préparation dans l’espace rafraîchit l’inventaire et rend la bonne publication disponible", async () => {
  const { bus } = await mount();
  const n = bus.queries("ListWorkspaces").length;
  await unfold(prep);
  await click(prep);
  await settle();
  expect(bus.queries("ListWorkspaces").length).toBeGreaterThan(n);
  expect(el(publish)).toBeVisible();
  await click(publish);
  await settle();
  expect(bus.commands("PublishIntegration")[0]?.request).toMatchObject({
    aggregate_id: id(67),
    expected_revision: 6,
    payload: { target_ref: main.branchRef },
  });
});
it("WS13 [301,302] Retrait annulé puis confirmé sur l’identifiant et la révision relus", async () => {
  const { bus } = await mount();
  await unfold(drop);
  await click(drop);
  expect(el(dialog)).toHaveTextContent(topic.path);
  const user = userEvent.setup();
  await user.click(within(el(dialog)).getByRole("button", { name: "Annuler" }));
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
  expect(has(dialog)).toBeNull();
  await click(drop);
  await user.click(within(el(dialog)).getByRole("button", { name: /Confirmer/ }));
  await settle();
  expect(bus.commands("RetireWorktree")).toHaveLength(1);
  expect(bus.commands("RetireWorktree")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: id(60),
    expected_revision: 4,
    payload: { worktree_id: id(60) },
  });
});
it("WS14 [] Sans projet actif aucun clonage ne doit être annoncé", async () => {
  const { bus } = await mount({ managed: true, noProject: true });
  await click(clone);
  type(repo, repoUrl);
  await click(send);
  await settle();
  expect(bus.commands("DeclareWorkIntent")).toHaveLength(0);
  expect(has(status)?.textContent ?? "").not.toMatch(/Clonage lancé/);
});
it("WS15 [] Après un rejet du service le message de clonage lancé doit disparaître", async () => {
  const { bus } = await mount({
    managed: true,
    config: { commands: { DeclareWorkIntent: (c) => ({ ...ack(c), state: "rejected" }) } },
  });
  await click(clone);
  type(repo, repoUrl);
  await click(send);
  await settle();
  expect(bus.commands("DeclareWorkIntent")).toHaveLength(1);
  expect(has(status)?.textContent ?? "").not.toMatch(/Clonage lancé/);
});
it("WS16 [] Une révision concurrente interdit de retirer une copie déjà modifiée", async () => {
  let rev = 4;
  const { bus } = await mount({
    config: {
      queries: {
        GetWorktree: () =>
          q({
            worktree_id: id(60),
            repo_id: "atlas",
            canonical_path: topic.path,
            branch_ref: topic.branchRef,
            dirty: false,
            state: "active",
            revision: rev,
          }),
      },
    },
  });
  await unfold(drop);
  await click(drop);
  expect(el(dialog)).toBeVisible();
  rev = 5;
  await click(refresh);
  await settle();
  expect(bus.queries("GetWorktree").length).toBeGreaterThan(1);
  if (has(dialog)) fireEvent.click(within(el(dialog)).getByRole("button", { name: /Confirmer/ }));
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const retireSelected = async () => {
  await unfold(drop);
  await click(drop);
  await userEvent.setup().click(within(el(dialog)).getByRole("button", { name: /Confirmer/ }));
  await settle();
};
it("WS17 [] Une copie retirée laisse la sélection sur le dossier principal et l’annonce", async () => {
  const { set, bus } = await mount({ managed: true });
  await retireSelected();
  expect(bus.commands("RetireWorktree")).toHaveLength(1);
  expect(set).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: W1.workspace_id, rootPath: W1.root_path }),
  );
  expect(el("workspace-retire-switched-primary")).toBeVisible();
});
it("WS18 [] La position d’une copie retirée en première ligne ne doit pas la faire passer pour le dossier principal", async () => {
  const { set, bus } = await mount({
    managed: true,
    config: { queries: { ListWorkspaces: q({ items: [W2, W1] }) } },
  });
  await retireSelected();
  expect(bus.commands("RetireWorktree")[0]?.request.aggregate_id).toBe(W2.worktree_id);
  expect(set).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: W1.workspace_id, rootPath: W1.root_path }),
  );
});
it("WS19 [] En l’absence de dossier de repli la sélection devient vide sans annoncer de bascule", async () => {
  const { set } = await mount({
    managed: true,
    config: { queries: { ListWorkspaces: q({ items: [] }) } },
  });
  await retireSelected();
  expect(set).toHaveBeenLastCalledWith(null);
  expect(has("workspace-retire-switched-primary")).toBeNull();
});
it("WS20 [] Une réponse simplement acceptée ne doit pas annoncer le retrait de la copie", async () => {
  const { set, bus } = await mount({
    managed: true,
    config: {
      commands: { RetireWorktree: (c) => ({ ...ack(c), state: "accepted", operation_id: id(76) }) },
    },
  });
  await retireSelected();
  expect(bus.commands("RetireWorktree")).toHaveLength(1);
  expect(set).not.toHaveBeenCalled();
  expect(has("workspace-retire-switched-primary")).toBeNull();
});
it("WS21 [] Une cible retirée ou incohérente n’affecte pas la sélection partagée", async () => {
  for (const data of [
    null,
    { ...doc(), workspace_id: id(55), status: "retired" },
    { ...doc(), workspace_id: id(55), project_id: otherProject },
    { ...doc(), workspace_id: id(88) },
  ]) {
    const { set, bus } = await mount({
      requested: true,
      config: { queries: { GetWorkspace: q(data) } },
    });
    expect(bus.queries("GetWorkspace")[0]?.request.payload.workspace_id).toBe(id(55));
    expect(set).not.toHaveBeenCalled();
    expect(el("workspace-nav-target-unavailable")).toBeVisible();
    cleanup();
  }
});
it("WS22 [] La cible retirée présente dans la page ne déclenche pas une seconde lecture", async () => {
  const { set, bus } = await mount({
    requested: true,
    config: {
      queries: {
        ListWorkspaces: q({ items: [{ ...W1, workspace_id: id(55), status: "retired" }] }),
      },
    },
  });
  expect(set).not.toHaveBeenCalled();
  expect(bus.queries("GetWorkspace")).toHaveLength(0);
  expect(el("workspace-nav-target-unavailable")).toBeVisible();
  expect(has(P + "item-l1368")).toBeNull();
});
it("WS23 [] La mesure imbriquée est affichée et les deux réponses dégradées gardent la jauge antérieure", async () => {
  await mount({ managed: true });
  const res = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          persistent_workspace: {
            workspace_dir: "/workspace/equipe",
            storage_limit_mib: 40,
            storage_used_bytes: 20971520,
          },
        }),
      ),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("null"))
    .mockResolvedValueOnce(new Response("{}"));
  vi.stubGlobal("fetch", res);
  await click(meter);
  await settle();
  expect(el("persistent-workspace-dir")).toHaveTextContent("/workspace/equipe");
  expect(within(el(gauge)).getByRole("progressbar")).toHaveAttribute("max", "40");
  expect(within(el(gauge)).getByRole("progressbar")).toHaveAttribute("value", "20");
  for (let i = 0; i < 2; i++) {
    await click(meter);
    await settle();
    expect(el("workspaces-alert-item-l1050")).toBeVisible();
    expect(within(el(gauge)).getByRole("progressbar")).toHaveAttribute("value", "20");
  }
  await click(meter);
  await settle();
  expect(has("workspaces-alert-item-l1050")).toBeNull();
  expect(within(el(gauge)).queryByRole("progressbar")).toBeNull();
  expect(el(gauge)).toHaveTextContent("20 Mio");
});
it("WS24 [] Annuler le sélecteur de fichiers ne déclenche ni nouvelle mesure ni affichage trompeur", async () => {
  const { meterRead } = await mount({ managed: true });
  await click(attach);
  fireEvent.change(el(inline + "import-input"), { target: { files: [] } });
  expect(meterRead).not.toHaveBeenCalled();
  expect(has(inline + "import-status")).toBeNull();
  await click(attach);
  expect(has("workspace-quick-import-guide")).toBeNull();
});
it("WS25 [] Le détail de la copie devenu indisponible rend le retrait inutilisable", async () => {
  const { bus } = await mount({ config: { queries: { GetWorktree: fail } } });
  await unfold(drop);
  expect(el("workspaces-alert-impossible-de-verifier-l-eta")).toBeVisible();
  expect(el(drop)).toBeDisabled();
  fireEvent.click(el(drop));
  expect(has(dialog)).toBeNull();
  expect(bus.commands("RetireWorktree")).toHaveLength(0);
});
it("WS26 [] La première lecture d’un espace sans fiche de projet partagée bascule sur le dépôt de la cible", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([
        {
          project_id: project,
          name: "Papeterie",
          repositories: [
            { repo_id: "atlas", root_path: "/workspace/papier", default_branch: "main" },
          ],
        },
      ]),
      ListWorkspaces: q({ items: [{ ...W1, repo_id: "groupe" }] }),
      ListWorktrees: q({ items: [] }),
      GetWorkspaceDiff: q({}),
    },
  });
  render(
    <NavigationTargetContext.Provider
      value={{ kind: "workspace", projectId: project, id: W1.workspace_id, nonce: 6 }}
    >
      <WorkspacesSpace transport={bus} />
    </NavigationTargetContext.Provider>,
  );
  await settle();
  expect(bus.queries("ListWorktrees").at(-1)?.request.payload.repo_id).toBe("groupe");
});
it("WS27 [] La lecture ciblée hors page conserve la racine et le dépôt sans barre globale", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListWorkspaces: q({ items: [W1] }),
      GetWorkspace: q({ ...W2, repo_id: "groupe" }),
      ListWorktrees: q({ items: [] }),
      GetWorktree: fail,
      GetWorkspaceDiff: q({}),
    },
  });
  render(
    <NavigationTargetContext.Provider
      value={{ kind: "workspace", projectId: project, id: W2.workspace_id, nonce: 7 }}
    >
      <WorkspacesSpace transport={bus} />
    </NavigationTargetContext.Provider>,
  );
  await settle();
  expect(bus.queries("GetWorkspace")[0]?.request.payload.workspace_id).toBe(W2.workspace_id);
  expect(bus.queries("ListWorktrees").at(-1)?.request.payload.repo_id).toBe("groupe");
  expect(el("workspaces-alert-lecture-de-la-copie-selectio")).toBeVisible();
});
it("WS28 [] La branche sans nom prend le libellé de dossier et respecte le format d’empreinte du dépôt", async () => {
  const alt = {
    ...worktree(main),
    path: "/workspace/detache",
    branch_ref: null,
    head_oid: { hex: "b".repeat(64) },
  };
  await mount({
    config: { queries: { ListWorktrees: q({ object_format: "sha256", items: [alt] }) } },
  });
  expect(el(select + "-input")).toHaveValue("detache");
  await unfold(prep);
  const oid = "workspace-integration-input-invalide";
  type(oid, "a".repeat(40));
  expect(el(prep)).toBeDisabled();
  expect(el("integration-oid-error")).toHaveTextContent("64");
  type(oid, "a".repeat(64));
  expect(el(prep)).toBeEnabled();
});
it("WS29 [] La démonstration vide indique pourquoi le formulaire est absent", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListWorkspaces: q({ items: [] }),
    },
  });
  render(<WorkspacesSpace transport={bus} demoMode />);
  await settle();
  expect(el("workspace-add-demo-note")).toBeVisible();
  expect(has(add)).toBeNull();
  expect(has(add + "-2")).toBeNull();
});
it("WS30 [] Un refus temporaire bloque le double retrait et conserve le dossier actif", async () => {
  const { set, bus } = await mount({
    managed: true,
    config: {
      commands: {
        RetireWorktree: () => {
          throw Object.assign(new Error("Service occupé"), {
            code: "Busy",
            retry_class: "after_backoff",
          });
        },
      },
    },
  });
  await retireSelected();
  expect(el(drop)).toBeDisabled();
  expect(set).not.toHaveBeenCalled();
  expect(bus.commands("RetireWorktree")).toHaveLength(1);
  expect(has("workspace-retire-switched-primary")).toBeNull();
});
it("WS31 [] Le raccourci de clonage doit déduire le nom du dépôt pour la syntaxe courte sans sous-groupe", async () => {
  const { bus } = await mount({ managed: true });
  await click(clone);
  type(repo, "git@git.example.test:notes.git");
  await click(send);
  await settle();
  expect(bus.commands("DeclareWorkIntent")[0]?.request.payload.root_path).toBe(
    persistent.workspace_dir + "/notes",
  );
});
