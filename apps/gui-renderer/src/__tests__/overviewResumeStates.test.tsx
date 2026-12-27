// SPDX-License-Identifier: Apache-2.0
// T-F005-008. Seule la destination de lecture est observée, sans exécution.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OverviewResume } from "../spaces/OverviewResume";
import { FixtureTransport } from "../test/fixtureTransport";
import type { QueryResponse } from "../ipc/types";
const a = "00000000-0000-4000-8000-000000000101";
const b = "00000000-0000-4000-8000-000000000102";
const open = "00000000-0000-4000-8000-000000000201";
const older = "00000000-0000-4000-8000-000000000202";
const mission = "00000000-0000-4000-8000-000000000301";
const response = (rows: unknown[], project = a): QueryResponse => ({
  request_id: a,
  result: { project_id: project, items: rows, next_cursor: null, coverage: { status: "complete" } },
  watermark: null,
});
const entry = (id: string, state: string) => ({
  run_id: id,
  state,
  mission_id: mission,
  purpose: "operational",
  workflow_version_id: "wf.catalog@7",
  revision: 3,
});
function workspace(bus: FixtureTransport) {
  const navigate = vi.fn();
  const view = (projectId: string | null, enabled = true, attempt = 0) => (
    <OverviewResume
      projectId={projectId}
      projectName={null}
      enabled={enabled}
      attempt={attempt}
      transport={bus}
      onOpenTarget={navigate}
    />
  );
  return { navigate, view };
}
it.each([
  ["prepared", "Prête"],
  ["running", "En cours"],
  ["paused", "En pause"],
  ["blocked", "Bloquée"],
  ["cancelling", "Annulation en cours"],
] as const)("propose la première exécution ouverte %s", async (state, label) => {
  const bus = new FixtureTransport({
    queries: {
      ListRuns: response([
        entry("00000000-0000-4000-8000-000000000203", "succeeded"),
        entry(open, state),
        entry(older, "paused"),
      ]),
      ListMissions: response([]),
    },
  });
  const { navigate, view } = workspace(bus);
  render(view(a));
  const button = await screen.findByRole("button", { name: /Exécution du workflow/ });
  expect(button).toHaveTextContent(label);
  fireEvent.click(button);
  expect(navigate.mock.calls[0]?.[0], "première exécution de la page").toMatchObject({
    kind: "run",
    id: open,
    projectId: a,
  });
  expect(bus.queries("ListRuns")[0]?.request).toEqual({
    project_id: a,
    payload: { page_size: 20 },
  });
  expect(navigate).toHaveBeenCalledTimes(1);
});
it("n’attribue aucune destination aux lignes terminées ou incomplètes", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListRuns: response([
        entry(open, "failed"),
        entry(older, "cancelled"),
        { state: "running" },
        { run_id: open },
      ]),
      ListMissions: response([]),
    },
  });
  const { navigate, view } = workspace(bus);
  await act(async () => {
    render(view(a));
    await Promise.resolve();
  });
  expect(screen.queryByText("Reprendre")).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
});
it("conserve la mission seule lorsque la page des exécutions manque", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListRuns: () => Promise.reject(new Error("chargement indisponible")),
      ListMissions: response([
        { mission_id: mission, project_id: a, revision: 1, state: "active", title: mission },
      ]),
    },
  });
  const { navigate, view } = workspace(bus);
  render(view(a));
  fireEvent.click(await screen.findByRole("button", { name: /Mission 1/ }));
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "mission", projectId: a, id: mission }),
  );
  expect(screen.queryByText("Exécution du workflow")).toBeNull();
});
it("retire les destinations masquées et reprend la lecture à la réouverture", async () => {
  const bus = new FixtureTransport({
    queries: { ListRuns: response([entry(open, "running")]), ListMissions: response([]) },
  });
  const { view } = workspace(bus);
  const panel = render(view(null));
  panel.rerender(view(a, false));
  expect(bus.queries("ListRuns")).toHaveLength(0);
  expect(bus.queries("ListMissions")).toHaveLength(0);
  panel.rerender(view(a));
  expect(await screen.findByText("En cours")).toBeVisible();
  panel.rerender(view(a, false));
  expect(screen.queryByText("Reprendre")).toBeNull();
  panel.rerender(view(a, true, 1));
  expect(await screen.findByText("En cours")).toBeVisible();
  expect(bus.queries("ListRuns")).toHaveLength(2);
  expect(bus.queries("ListMissions")).toHaveLength(2);
});
it("ignore le retour de l’ancienne lecture après changement de projet", async () => {
  let finish!: (response: QueryResponse) => void;
  const delayed = new Promise<QueryResponse>((ok) => {
    finish = ok;
  });
  const bus = new FixtureTransport({
    queries: {
      ListRuns: (q) => (q.project_id === a ? delayed : response([entry(older, "prepared")], b)),
      ListMissions: (q) => response([], q.project_id ?? a),
    },
  });
  const { view, navigate } = workspace(bus);
  const panel = render(view(a));
  panel.rerender(view(b));
  const button = await screen.findByRole("button", { name: /Prête/ });
  await act(async () => {
    finish(response([entry(open, "running")]));
    await delayed;
  });
  fireEvent.click(button);
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "run", projectId: b, id: older }),
  );
  expect(screen.queryByText("En cours")).toBeNull();
});
