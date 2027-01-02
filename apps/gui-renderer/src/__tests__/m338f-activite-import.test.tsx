// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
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

import { RuntimeContext, useRuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { ReactNode } from "react";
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
const doc = (root_path = src.path_or_uri) => ({
  workspace_id: id(50),
  project_id: project,
  root_path,
  status: "active",
  repo_id: "atlas",
  worktree_id: null,
});
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
const stage = "workspace-inline-import-input",
  status = "workspace-inline-import-status",
  zone = "workspace-inline-import-zone",
  open = "workspaces-btn-item-l1060",
  measure = "workspaces-btn-actualiser-la-mesure",
  meter = "persistent-workspace-storage-gauge",
  warning = "workspaces-alert-item-l1050";
const state = (mib: number) =>
  Response.json({
    workspace_dir: persistent.workspace_dir,
    storage_limit_mib: 20,
    storage_used_bytes: mib * 1048576,
  });
const upload = async (...files: File[]) => {
  await act(async () => {
    fireEvent.change(el(stage), { target: { files } });
    await Promise.resolve();
  });
};
const kilo = (name: string) => new File(["données de démonstration"], name, { type: "text/plain" });
async function init(reply: () => Promise<Response>) {
  const readings = vi.fn(reply);
  vi.stubGlobal("fetch", readings);
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Papeterie" }]),
      ListWorkspaces: q({ items: [doc()] }),
      GetWorkspaceDiff: q({}),
    },
  });
  render(
    <Context>
      <WorkspacesSpace transport={bus} />
    </Context>,
  );
  await settle();
  await click(open);
  expect(el(zone)).toBeVisible();
  return { bus, readings };
}
it("FD01 Le sélecteur conserve son type, la sélection multiple et les deux noms Unicode avec la mesure actualisée", async () => {
  const { readings } = await init(() => Promise.resolve(state(7)));
  expect(el(stage)).toHaveClass("ovpt-ui-file-input", "sr-only");
  expect(el(stage)).toHaveAttribute("multiple");
  expect(el(stage)).toHaveAttribute("type", "file");
  await userEvent.setup().upload(el(stage), [kilo("Été & coût.txt"), kilo("文章 📎.txt")]);
  await settle();
  expect(el(status)).toHaveTextContent("Été & coût.txt, 文章 📎.txt");
  expect(readings).toHaveBeenCalledOnce();
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "7");
});
it("FD02 Une annulation sans fichier ne lance aucun rafraîchissement et ne déclare rien préparé", async () => {
  const { readings } = await init(() => Promise.resolve(state(7)));
  await upload();
  expect(readings).not.toHaveBeenCalled();
  expect(has(status)).toBeNull();
});
it("FD03 La préparation de fichiers ne doit pas déclarer la jauge actualisée sur une mesure en erreur", async () => {
  const { readings } = await init(() => Promise.resolve(new Response(null, { status: 503 })));
  await upload(kilo("Lots.txt"));
  expect(readings).toHaveBeenCalledOnce();
  expect(el(warning)).toBeVisible();
  expect(el(status)).toHaveTextContent("Lots.txt");
  expect(el(status)).not.toHaveTextContent("jauge actualisée");
});
it("FD04 Une mesure encore en cours ne doit pas être annoncée comme terminée", async () => {
  let release!: (r: Response) => void;
  const pending = new Promise<Response>((ok) => {
    release = ok;
  });
  await init(() => pending);
  await upload(kilo("Attente.txt"));
  expect(el(measure)).toBeDisabled();
  const notice = el(status).textContent;
  await act(async () => {
    release(state(11));
    await pending;
  });
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "11");
  expect(notice).not.toContain("jauge actualisée");
});
it("FD05 Deux sélections rapprochées doivent conserver la mesure correspondant à la plus récente", async () => {
  let release!: (r: Response) => void;
  const pending = new Promise<Response>((ok) => {
    release = ok;
  });
  let n = 0;
  const { readings } = await init(() => (n++ === 0 ? pending : Promise.resolve(state(12))));
  await upload(kilo("Premier.txt"));
  await upload(kilo("Deuxième.txt"));
  expect(readings).toHaveBeenCalledTimes(2);
  expect(el(status)).toHaveTextContent("Deuxième.txt");
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "12");
  await act(async () => {
    release(state(4));
    await pending;
  });
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "12");
});
it("FD06 Deux sélections dans l’ordre gardent la dernière mesure et les bons noms", async () => {
  let n = 0;
  const { readings } = await init(() => Promise.resolve(state(++n * 4)));
  await upload(kilo("Lot premier.txt"));
  await upload(kilo("Lot suivant.txt"));
  expect(el(status)).toHaveTextContent("Lot suivant.txt");
  expect(el(status)).not.toHaveTextContent("Lot premier.txt");
  expect(readings).toHaveBeenCalledTimes(2);
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "8");
});
it("FD07 Une erreur tardive de la première sélection ne doit pas rendre la mesure réussie suivante indisponible", async () => {
  let release!: (r: Response) => void;
  const pending = new Promise<Response>((ok) => {
    release = ok;
  });
  let n = 0;
  await init(() => (n++ === 0 ? pending : Promise.resolve(state(10))));
  await upload(kilo("Avant.txt"));
  await upload(kilo("Après.txt"));
  expect(has(warning)).toBeNull();
  await act(async () => {
    release(new Response(null, { status: 503 }));
    await pending;
  });
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "10");
  expect(has(warning)).toBeNull();
});
it("FD08 Déposer des fichiers comme annoncé doit mettre à jour leur sélection sans nouvelle boîte de dialogue", async () => {
  const { readings } = await init(() => Promise.resolve(state(3)));
  expect(el(zone)).toHaveTextContent(/déposez/);
  const file = kilo("Papier.txt");
  await act(async () => {
    fireEvent.drop(el(zone), {
      dataTransfer: {
        files: [file],
        types: ["Files"],
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      },
    });
    await Promise.resolve();
  });
  expect([
    has(status)?.textContent.includes(file.name) ?? false,
    readings.mock.calls.length,
  ]).toEqual([true, 1]);
});
it("FD09 Une sélection conservée après fermeture ne doit pas annoncer des fichiers que le champ ne porte plus", async () => {
  await init(() => Promise.resolve(state(7)));
  await userEvent.setup().upload(el(stage), kilo("Conserver.txt"));
  expect((el(stage) as HTMLInputElement).files).toHaveLength(1);
  await click(open);
  expect(has(stage)).toBeNull();
  await click(open);
  const count = (el(stage) as HTMLInputElement).files?.length ?? 0;
  expect([Boolean(has(status)), count]).not.toEqual([true, 0]);
});
it("FD10 Une mesure de stockage refusée peut être relancée sans resélectionner les fichiers", async () => {
  let n = 0;
  const { readings } = await init(() =>
    Promise.resolve(n++ === 0 ? new Response(null, { status: 503 }) : state(8)),
  );
  await upload(kilo("Garder.txt"));
  expect(el(warning)).toBeVisible();
  await click(measure);
  expect(has(warning)).toBeNull();
  expect(readings).toHaveBeenCalledTimes(2);
  expect(el(status)).toHaveTextContent("Garder.txt");
  expect(within(el(meter)).getByRole("progressbar")).toHaveAttribute("value", "8");
});
