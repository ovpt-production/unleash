// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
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
import { WorkspaceAddForm } from "../spaces/WorkspaceAddForm";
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
const P = "workspace-add-form-",
  B = P + "btn-",
  refresh = B + "relire-la-configuration-du-p",
  dir = P + "field-chemin-du-dossier",
  mode = P + "field-acces-de-la-nouvelle-source",
  save = B + "enregistrer-cet-espace";
async function start({
  managed = false,
  incident = "",
  root = src.path_or_uri,
  demo = false,
} = {}) {
  const selected = vi.fn(),
    close = vi.fn(),
    change = vi.fn();
  let version = 7;
  const bus = new FixtureTransport({
    queries: {
      GetProject: () => {
        if (incident === "error") {
          incident = "";
          fail();
        }
        if (incident === "invalid") {
          incident = "";
          return q({ project_id: otherProject, revision: 7 });
        }
        return q(proj(version));
      },
      GetWorkspace: () =>
        q({ ...doc(root), project_id: incident === "changed" ? otherProject : project }),
    },
    commands: {
      ReviseProject: (cmd) => {
        if (incident === "conflict") {
          incident = "";
          version = 8;
          throw Object.assign(new Error("Modification concurrente"), { code: "RevisionConflict" });
        }
        return { ...ack(cmd), result_ref: "workspace:" + id(50) };
      },
    },
  });
  render(
    <Context managed={managed}>
      <WorkspaceAddForm
        transport={bus}
        projectId={project}
        demoMode={demo}
        onChange={change}
        onSelected={selected}
        onClose={close}
      />
    </Context>,
  );
  await settle();
  return { bus, change, selected, close };
}
it("WA01 [252] Sur un espace géré le panneau explicatif se ferme sans ajouter de source", async () => {
  const { close, bus } = await start({ managed: true });
  expect(el("workspace-add-k8s-blocked")).toBeVisible();
  await click(B + "close");
  expect(close).toHaveBeenCalledOnce();
  expect(bus.commands("ReviseProject")).toHaveLength(0);
});
it("WA02 [253,254] Après erreur de lecture le réessai restaure le formulaire, puis fermer n’enregistre rien", async () => {
  const { close, bus } = await start({ incident: "error" });
  await click(P + "query-item-l247-retry");
  expect(await key(dir + "-input")).toHaveFocus();
  expect(bus.queries("GetProject")).toHaveLength(2);
  await click(B + "close-2");
  expect(close).toHaveBeenCalledOnce();
  expect(bus.commands("ReviseProject")).toHaveLength(0);
});
it("WA03 [255,256,258] Une réponse incohérente se relit avant d’adopter un dossier déclaré sans le dupliquer", async () => {
  const { bus, change, selected } = await start({ incident: "invalid" });
  expect(el("workspace-add-invalid-project")).toBeVisible();
  await click(refresh);
  await pick(dir, /papier/);
  expect(el("workspace-add-declared-mode")).toBeVisible();
  expect(el(mode + "-input")).toBeDisabled();
  await click(save);
  await settle();
  expect(bus.commands("ReviseProject")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: project,
    expected_revision: 7,
    payload: { sources: [src], adopt_workspace: { root_path: src.path_or_uri } },
  });
  expect(bus.queries("GetWorkspace")[0]?.request.payload.workspace_id).toBe(id(50));
  expect(selected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ projectId: project, id: id(50), rootPath: src.path_or_uri }),
  );
  expect(change).toHaveBeenCalledOnce();
  expect(el(save)).toBeDisabled();
});
it("WA04 [257] Une nouvelle source conserve le mode choisi et le nom du dossier dans la commande", async () => {
  const root = "/workspace/notes";
  const { bus, selected } = await start({ root });
  type(dir + "-input", root);
  fireEvent.blur(el(dir + "-input"));
  await pick(mode, /Lecture seule/);
  await click(save);
  await settle();
  expect(bus.commands("ReviseProject")[0]?.request.payload).toMatchObject({
    sources: [src, { kind: "directory", label: "notes", path_or_uri: root, read_only: true }],
    adopt_workspace: { root_path: root },
  });
  expect(selected).toHaveBeenCalledWith(expect.objectContaining({ rootPath: root }));
});
it("WA05 [259] Après conflit on relit le projet puis une nouvelle tentative vise la nouvelle révision", async () => {
  const { bus, selected } = await start({ incident: "conflict" });
  await pick(dir, /papier/);
  await click(save);
  await click(refresh + "-2");
  await settle();
  expect(bus.queries("GetProject")).toHaveLength(2);
  expect(selected).not.toHaveBeenCalled();
  await click(save);
  await settle();
  expect(bus.commands("ReviseProject").map((c) => c.request.expected_revision)).toEqual([7, 8]);
  expect(selected).toHaveBeenCalledOnce();
});
it("WA06 [] Si le projet relu diffère aucune sélection n’est proposée", async () => {
  const { selected } = await start({ incident: "changed" });
  await pick(dir, /papier/);
  await click(save);
  await settle();
  expect(selected).not.toHaveBeenCalled();
  expect(el(P + "alert-item-l362")).toBeVisible();
});
it("WA07 [] Si la racine relue diffère la sélection du dossier inattendu doit être suspendue", async () => {
  const { selected, bus } = await start({ root: "/workspace/autre" });
  await pick(dir, /papier/);
  await click(save);
  await settle();
  expect(bus.commands("ReviseProject")[0]?.request.payload.adopt_workspace).toEqual({
    root_path: src.path_or_uri,
  });
  expect(selected).not.toHaveBeenCalled();
});
it("WA08 [] En démo sans fiche modifiable, la relecture et la soumission sont absentes", async () => {
  await start({ demo: true, incident: "invalid" });
  expect(el("workspace-add-invalid-project")).toHaveTextContent(/démonstration/);
  expect(has(refresh)).toBeNull();
  expect(has(save)).toBeNull();
});
