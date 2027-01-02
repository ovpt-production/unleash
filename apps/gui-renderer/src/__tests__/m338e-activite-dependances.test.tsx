// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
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

import { useState } from "react";
import { MissionDependencies } from "../spaces/MissionDependencies";
const center = {
  id: id(8),
  projectId: project,
  title: "Révision",
  state: "active",
  revision: 4,
  ownerRef: "atelier",
  ownerEpoch: 1,
  leaderAgentId: null,
  ownerAgentId: null,
};
const dep = (n: number) => ({
  dependency_id: id(50 + n),
  producer_mission_id: center.id,
  consumer_mission_id: id(10 + n),
  expected_resource_ref: "lien-" + String(n),
  satisfied_evidence_id: id(31),
  state: "pending",
});
const open = () => click("mission-dependencies-disclosure-dependances-de-la-mission");
const btn = (suffix: string) => "mission-dependencies-btn-" + suffix;
const query = () => new URL(location.href).searchParams;
function viewer(mode = "ok") {
  let seen = 0,
    peers = 0;
  const choose = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListDependencies: ({ payload }) => {
        if (!payload.producer_mission_id) return q({ items: [] });
        if (mode === "retry" && !seen++) return fail();
        const n = Number(payload.opaque_cursor ?? 1);
        return q({ items: [dep(n)], ...(n < 3 ? { next_cursor: String(n + 1) } : {}) });
      },
      GetMission: ({ payload }) => {
        if (mode === "peer" && !peers++) return fail();
        return mode === "wrong"
          ? q({ ...center, mission_id: id(82), title: "Titre étranger" })
          : q({ ...center, mission_id: payload.mission_id, title: "Classement" });
      },
      GetDependency: () =>
        mode === "wrongRef" ? q(dep(2)) : mode === "direct" ? q(dep(7)) : q(null),
    },
  });
  function Panel() {
    const [attempt, set] = useState(0);
    return (
      <MissionDependencies
        transport={bus}
        mission={center}
        missions={[center]}
        attempt={attempt}
        refresh={() => {
          set((k) => k + 1);
        }}
        onSelectMission={choose}
      />
    );
  }
  render(<Panel />);
  return { bus, choose };
}
it("DP01 [150,151,153,155,156] Après une panne, relire la relation puis visiter la mission du second bout", async () => {
  const { bus, choose } = viewer("retry");
  expect(bus.queries("ListDependencies")).toEqual([]);
  await open();
  await click(btn("retry"));
  await click(btn("dependance-de-p0-a-p1"));
  expect(bus.queries("ListDependencies")).toHaveLength(4);
  expect(query().get("missionDependency")).toBe(id(51));
  await click("mission-dependencies-disclosure-details-techniques-de-la-dep");
  expect(screen.getByText("lien-1")).toBeVisible();
  expect(screen.getByText(id(31))).toBeVisible();
  await click(btn("voir-la-mission-liee"));
  expect(choose).toHaveBeenCalledExactlyOnceWith(id(11));
});
it("DP02 [152] L’erreur sur le nom est reprise sans relire les relations", async () => {
  const { bus } = viewer("peer");
  await open();
  await click(btn("relancer-la-lecture-des-noms"));
  expect(await screen.findByText("Classement")).toBeVisible();
  expect(bus.queries("GetMission").map((q) => q.request.payload.mission_id)).toEqual([
    id(11),
    id(11),
  ]);
  expect(has("dependency-peers-error")).toBeNull();
  expect(bus.queries("ListDependencies")).toHaveLength(2);
});
it("DP03 [154] La fermeture de la cible absente conserve le contexte et nettoie l’identifiant", async () => {
  history.replaceState(null, "", "/missions?missionDependency=" + id(57) + "&p=3");
  viewer();
  await click(btn("close"));
  expect(query().has("missionDependency")).toBe(false);
  expect(query().get("p")).toBe("3");
  expect(has("dependency-direct-missing")).toBeNull();
});
it("DP04 [157,158,159] Trois pages sans branche entrante puis deux retours, contrôle des deux curseurs", async () => {
  const { bus } = viewer();
  await open();
  for (const cursor of ["2", "3"]) {
    await click(btn("dependances-suivantes"));
    await waitFor(() => {
      expect(query().get("missionDepFrom")).toBe(cursor);
    });
  }
  await waitFor(() => {
    expect(el(btn("dependances-suivantes"))).toBeDisabled();
  });
  await click(btn("page-precedente"));
  await waitFor(() => {
    expect(query().get("missionDepFrom")).toBe("2");
  });
  await click(btn("premiere-page"));
  await waitFor(() => {
    expect(query().has("missionDepFrom")).toBe(false);
  });
  expect(
    bus
      .queries("ListDependencies")
      .filter((x) => x.request.payload.producer_mission_id)
      .map((x) => x.request.payload.opaque_cursor ?? "1"),
  ).toEqual(["1", "2", "3", "2", "1"]);
});
it("DP05 [153] Revenir en arrière doit refermer la section quand le témoin d’ouverture disparaît", async () => {
  const { bus } = viewer();
  await open();
  await click(btn("dependance-de-p0-a-p1"));
  expect(query().get("missionDependency")).toBe(id(51));
  history.replaceState(null, "", "/missions");
  fireEvent.popState(window);
  await settle();
  expect(query().has("missionDependency")).toBe(false);
  expect(bus.queries("GetDependency")).toEqual([]);
  expect(
    el("mission-dependencies-disclosure-dependances-de-la-mission").closest("details"),
  ).not.toHaveAttribute("open");
});
it("DP06 [] Une dépendance demandée par lien direct hors page doit garder l’identité demandée", async () => {
  history.replaceState(null, "", "/missions?missionDependency=" + id(57));
  const { bus, choose } = viewer("direct");
  await click(btn("voir-la-mission-liee"));
  expect(choose).toHaveBeenCalledWith(id(17));
  expect(bus.queries("GetDependency")[0]?.request.payload.dependency_id).toBe(id(57));
});
it("DP07 [] Une dépendance portant un autre identifiant ne doit pas être présentée comme celle du lien direct", async () => {
  history.replaceState(null, "", "/missions?missionDependency=" + id(57));
  const { bus } = viewer("wrongRef");
  await settle();
  expect(bus.queries("GetDependency")[0]?.request.payload.dependency_id).toBe(id(57));
  expect(has(btn("voir-la-mission-liee"))).toBeNull();
});
it("DP08 [] Un résultat GetMission qui désigne une autre mission ne doit pas en renommer la cible", async () => {
  const { bus } = viewer("wrong");
  await open();
  await key(btn("dependance-de-p0-a-p1"));
  await settle();
  expect(bus.queries("GetMission")[0]?.request.payload.mission_id).toBe(id(11));
  expect(screen.queryByText("Titre étranger")).toBeNull();
});

it("DP09 [] Rechargement puis historique restaurent les bons curseurs entrants et sortants", async () => {
  history.replaceState(
    null,
    "",
    "/missions?missionDependencies=1&missionDepFrom=2&missionDepTo=entree",
  );
  const { bus } = viewer();
  await settle();
  expect(bus.queries("ListDependencies").map((x) => x.request.payload.opaque_cursor)).toEqual([
    "2",
    "entree",
  ]);
  history.replaceState(null, "", "/missions?missionDependencies=1&missionDepFrom=3");
  fireEvent.popState(window);
  await settle();
  expect(bus.queries("ListDependencies").map((x) => x.request.payload.opaque_cursor)).toEqual([
    "2",
    "entree",
    "3",
  ]);
  expect(query().get("missionDepTo")).toBeNull();
});
it("DP10 [] Un lien hors mission, une relation incomplète et une date absente ne créent pas de lien vers un tiers", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListDependencies: q({ items: [{ dependency_id: id(87) }] }),
      GetDependency: q({ ...dep(3), producer_mission_id: id(19) }),
    },
  });
  history.replaceState(null, "", "/missions?missionDependency=" + id(53));
  render(
    <MissionDependencies
      transport={bus}
      mission={center}
      missions={[center]}
      attempt={0}
      refresh={vi.fn()}
      onSelectMission={vi.fn()}
    />,
  );
  await settle();
  expect(el("dependency-direct-missing")).toBeVisible();
  expect(has(btn("voir-la-mission-liee"))).toBeNull();
  expect(bus.queries("GetMission")).toHaveLength(0);
});
it("DP11 [] Repli d’une relation déjà sélectionnée et abandon du nom technique non exploitable", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListDependencies: ({ payload }) =>
        q({
          items: payload.producer_mission_id
            ? []
            : [{ ...dep(3), producer_mission_id: id(19), consumer_mission_id: center.id }],
        }),
      GetMission: q({ mission_id: id(19), title: id(19) }),
    },
  });
  const choose = vi.fn();
  render(
    <MissionDependencies
      transport={bus}
      mission={center}
      missions={[center]}
      attempt={0}
      refresh={vi.fn()}
      onSelectMission={choose}
    />,
  );
  await open();
  await key(btn("dependance-de-p0-a-p1"));
  await settle();
  const relation = btn("dependance-de-p0-a-p1");
  expect(el(relation)).not.toHaveAccessibleName(new RegExp(id(19)));
  await click(relation);
  await click(btn("voir-la-mission-liee"));
  expect(choose).toHaveBeenCalledWith(id(19));
  await click(relation);
  expect(query().get("missionDependency")).toBeNull();
  expect(has(btn("voir-la-mission-liee"))).toBeNull();
});
it("DP12 [] Plusieurs lectures simultanées, l’échec du nom entrant ne masque pas celui du sortant", async () => {
  const incoming = { ...dep(2), producer_mission_id: id(19), consumer_mission_id: center.id };
  const bus = new FixtureTransport({
    queries: {
      ListDependencies: ({ payload }) =>
        q({ items: payload.producer_mission_id ? [dep(1)] : [incoming] }),
      GetMission: ({ payload }) => (payload.mission_id === id(19) ? fail() : q(null)),
    },
  });
  render(
    <MissionDependencies
      transport={bus}
      mission={center}
      missions={[center]}
      attempt={0}
      refresh={vi.fn()}
      onSelectMission={vi.fn()}
    />,
  );
  await open();
  await waitFor(() => {
    expect(screen.getAllByTestId(btn("dependance-de-p0-a-p1"))).toHaveLength(2);
  });
  await settle();
  expect(el("dependency-peers-error")).toBeVisible();
  expect(bus.queries("GetMission").length).toBeGreaterThanOrEqual(2);
});
