// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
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
import { MissionDependencies } from "../spaces/MissionDependencies";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const toggle = "mission-dependencies-disclosure-dependances-de-la-mission",
  choose = "mission-dependencies-btn-dependance-de-p0-a-p1",
  show = "mission-dependencies-btn-voir-la-mission-liee",
  technical = "mission-dependencies-disclosure-details-techniques-de-la-dep";
const dep = (n: number) => ({
  dependency_id: id(90 + n),
  producer_mission_id: m.id,
  consumer_mission_id: id(20 + n),
  state: "pending",
  expected_resource_ref: "archive-" + String(n),
});
const name = (n: number) => "Dossier “" + String(n) + "”";
const row = (n: number) => ({ ...m, id: id(20 + n), title: name(n) });
const response = (n: number) =>
  q({ mission_id: id(20 + n), state: "active", title: name(n), project_id: project });
async function open(mode: "normal" | "deferred" | "failed" | "known" = "normal", total = 2) {
  let complete!: (r: ReturnType<typeof q>) => void, decline!: (e: Error) => void;
  const deferred = new Promise<ReturnType<typeof q>>((ok, bad) => {
    complete = ok;
    decline = bad;
  });
  const items = Array.from({ length: total }, (_, n) => dep(n + 1));
  const select = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListDependencies: ({ payload }) => q({ items: payload.producer_mission_id ? items : [] }),
      GetMission: ({ payload }) => {
        const index = items.findIndex((v) => v.consumer_mission_id === payload.mission_id) + 1;
        if (mode === "failed" && index === 2) fail();
        if (mode === "deferred" && index === 2) return deferred;
        return response(index);
      },
    },
  });
  render(
    <MissionDependencies
      transport={bus}
      mission={m}
      missions={mode === "known" ? [m, row(1), row(2)] : [m]}
      attempt={0}
      refresh={vi.fn()}
      onSelectMission={select}
    />,
  );
  await click(toggle);
  await waitFor(() => {
    expect(screen.getAllByTestId(choose)).toHaveLength(total);
  });
  await settle();
  return {
    bus,
    select,
    finish: async () =>
      act(async () => {
        complete(response(2));
        await deferred;
      }),
    reject: async () =>
      act(async () => {
        decline(new Error("Lot indisponible"));
        await deferred.catch(() => {});
      }),
  };
}
const names = () =>
  screen
    .getAllByTestId(choose)
    .map((button) => button.parentElement?.lastElementChild?.textContent);
it("FL01 Deux missions résolues dans le même tour donnent deux libellés, deux cibles et deux détails distincts", async () => {
  const { bus, select } = await open();
  expect(names()).toEqual([name(1), name(2)]);
  expect(bus.queries("GetMission")).toHaveLength(2);
  for (let n = 0; n < 2; n++) {
    const button = must(screen.getAllByTestId(choose)[n]);
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(el(show)).toHaveTextContent(name(n + 1));
    await click(show);
    expect(select).toHaveBeenLastCalledWith(id(21 + n));
    const pane = must(el(technical).closest("details"));
    if (!pane.open) await click(technical);
    expect(pane).toHaveTextContent("archive-" + String(n + 1));
  }
});
it("FL02 Les noms déjà connus ne relancent aucune requête et le dépliant conserve la cible", async () => {
  const { bus } = await open("known");
  expect(names()).toEqual([name(1), name(2)]);
  expect(bus.queries("GetMission")).toHaveLength(0);
  expect(el(toggle).parentElement).toHaveClass("ovpt-disclosure");
  await act(async () => {
    fireEvent.click(must(screen.getAllByTestId(choose)[1]));
    await Promise.resolve();
  });
  expect(el(show)).toHaveTextContent(name(2));
  await click(toggle);
  await waitFor(() => {
    expect(has(show)).toBeNull();
  });
  await click(toggle);
  expect(await key(show)).toHaveTextContent(name(2));
});
it("FL03 Un nom arrivé après le premier doit encore remplacer la mention générique de sa ligne", async () => {
  const { bus, finish } = await open("deferred");
  expect(bus.queries("GetMission").map((c) => c.request.payload.mission_id)).toEqual([
    id(21),
    id(22),
  ]);
  expect(names()[0]).toBe(name(1));
  expect(names()[1]).not.toBe(name(2));
  await finish();
  await settle();
  expect(names()).toEqual([name(1), name(2)]);
});
it("FL04 L’échec d’une deuxième réponse plus lente doit afficher le même réessai que l’échec immédiat", async () => {
  const { bus, reject } = await open("deferred");
  expect(bus.queries("GetMission")).toHaveLength(2);
  expect(names()[0]).toBe(name(1));
  await reject();
  await settle();
  expect(has("dependency-peers-error")).not.toBeNull();
});
it("FL05 Une erreur immédiate sur le second nom préserve le premier et propose de relire", async () => {
  const { bus } = await open("failed");
  expect(bus.queries("GetMission")).toHaveLength(2);
  expect(names()[0]).toBe(name(1));
  expect(el("dependency-peers-error")).toBeVisible();
  expect(el("mission-dependencies-btn-relancer-la-lecture-des-noms")).toBeEnabled();
});
it("FL06 Une page de plusieurs noms doit résoudre chaque libellé au-delà du premier groupe", async () => {
  const { bus } = await open("normal", 9);
  await settle();
  const queried = bus.queries("GetMission").map((x) => x.request.payload.mission_id);
  expect(new Set(queried).size).toBe(9);
  expect(names()).toEqual(Array.from({ length: 9 }, (_, i) => name(i + 1)));
});
it("FL07 La validation du nom après repli ne doit pas rouvrir le volet", async () => {
  const { finish } = await open("deferred");
  await click(toggle);
  await waitFor(() => {
    expect(screen.queryAllByTestId(choose)).toHaveLength(0);
  });
  await finish();
  expect(el(toggle).closest("details")?.open).toBe(false);
  expect(screen.queryAllByTestId(choose)).toHaveLength(0);
});
