// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

import { useState } from "react";
import { HierarchyPanel } from "../components/HierarchyPanel";
import type { TimelineEventItem } from "../ipc/types";
const evt = (n = 1, who = id(21)): TimelineEventItem => ({
  severity: n % 2 ? "attention" : "info",
  summary: "Action numéro " + String(n),
  envelope: {
    event_id: id(1000 + n),
    stream_id: id(900),
    sequence: n,
    event_type: "RunCreated",
    schema_version: 1,
    occurred_at: "2027-01-01T10:01:00Z",
    recorded_at: "2027-01-01T10:01:00Z",
    project_id: project,
    aggregate_id: who,
    aggregate_revision: 1,
    actor_ref: "operator",
    correlation_id: project,
    command_id: project,
    causation: { kind: "command", id: project },
    payload_hash: "sha256:" + "a".repeat(64),
    payload: { agent_id: who, mission_id: id(6) },
    sensitivity: "project",
  },
});
const P = "hierarchy-btn-",
  tile = "hierarchy-diagram-btn-modele-aucun-evenement-recen",
  graph = "agent-hierarchy-graph";
const params = () => new URL(location.href).searchParams;
const person = (n: number, name = "Personne " + String(n), level = "N") => ({
  agent_id: id(n),
  name,
  project_id: project,
  state: "active",
  revision: 2,
  level,
});
const item = { ...evt().envelope, event_type: "ReleveTermine" };
const reveal = async (s: string, open: boolean) => {
  const summary = await key(s);
  await userEvent.setup().click(summary);
  await waitFor(() => {
    expect(summary.closest("details")?.open).toBe(open);
  });
  return summary;
};
async function panel({
  compact = false,
  missing = false,
  empty = false,
  failList = false,
  failParent = false,
  fold = false,
  paging = true,
  errPage = false,
  deep = "",
} = {}) {
  const north = Array.from({ length: 6 }, (_, n) => ({
    ...person(21 + n),
    organization_parent_id: n === 0 && missing ? id(66) : null,
  }));
  const south = person(51, "Soleil");
  const activity = vi.fn(),
    related = vi.fn<(ev: { envelope: { event_id: string } }) => void>(),
    refresh = vi.fn(),
    create = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      GetActivitySnapshot: q({
        stream_id: id(900),
        sequence: 1,
        recent_events: empty ? [] : [item],
      }),
      ListInvocations: q({ items: [] }),
      DiscoverTerminals: q({ items: [] }),
      ListAgents: ({ payload, project_id }) => {
        if (project_id === null) {
          if (failParent) {
            failParent = false;
            fail();
          }
          return q({ items: [person(66, "Camille", "N+1")] });
        }
        if (failList) {
          failList = false;
          fail();
        }
        if (payload.opaque_cursor) {
          if (errPage) {
            errPage = false;
            fail();
          }
          return q({ items: [south] });
        }
        return q({ items: empty ? [] : north, next_cursor: paging && !empty ? "sud" : null });
      },
      GetAgent: ({ payload }) =>
        payload.agent_id === id(99)
          ? fail()
          : q({ agent_id: payload.agent_id, project_id: project, revision: 2 }),
    },
  });
  function View() {
    const [attempt, set] = useState(0);
    return (
      <HierarchyPanel
        transport={bus}
        enabled
        projectId={project}
        attempt={attempt}
        compactOrganization={fold}
        compactEmpty={compact}
        onRefresh={() => {
          refresh();
          set((n) => n + 1);
        }}
        onOpenActivity={activity}
        onOpenRelated={related}
        onCreateAgent={create}
      />
    );
  }
  history.replaceState(null, "", "/?autre=ok" + deep);
  render(<View />);
  await settle();
  return { activity, related, refresh, create, bus };
}
it("HP01 [57,58,63] Recherche projet, ouverture hors page et retour à l’organisation", async () => {
  const { bus } = await panel();
  await click(P + "rechercher-sur-tout-le-proje");
  await settle();
  expect(bus.queries("ListAgents").some((x) => x.request.payload.opaque_cursor === "sud")).toBe(
    true,
  );
  await pick("hierarchy-field-rechercher-un-agent", /Soleil/);
  expect(await key("hierarchy-inspector")).toHaveTextContent("Soleil");
  expect(params().get("agentFocus")).toBe(id(51));
  expect(params().get("agent")).toBe(id(51));
  await click(P + "revoir-l-organisation");
  expect(has("hierarchy-inspector")).toBeNull();
  expect(params().get("agentFocus")).toBeNull();
  expect(params().get("agent")).toBeNull();
  expect(screen.getAllByTestId(tile)).toHaveLength(3);
});
it("HP02 [59] Sélection, focus restauré, retour navigateur et lien direct", async () => {
  await panel();
  const person = must(screen.getAllByTestId(tile)[0]);
  await userEvent.setup().click(person);
  expect(params().get("agent")).toBe(id(21));
  expect(el("hierarchy-inspector")).toHaveTextContent("Personne 21");
  await click("hierarchy-inspector-btn-fermer-le-detail");
  expect(person).toHaveFocus();
  expect(params().get("agent")).toBeNull();
  for (const target of [id(23), null]) {
    act(() => {
      history.replaceState(null, "", "/?autre=ok" + (target ? "&agent=" + target : ""));
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await settle();
    if (target) expect(el("hierarchy-inspector")).toHaveTextContent("Personne 23");
    else expect(has("hierarchy-inspector")).toBeNull();
  }
  expect(params().get("autre")).toBe("ok");
});
it("HP03 [60] Le réessai de l’ancêtre récupère le parent puis le lien avec sa cible", async () => {
  const { bus } = await panel({ missing: true, failParent: true });
  await click(P + "retry");
  expect(await key("hierarchy-diagram-btn-evenements-recents-qui-conce")).toHaveAccessibleName(
    /Camille/,
  );
  expect(bus.queries("ListAgents").filter((x) => x.request.project_id === null)).toHaveLength(2);
  expect(has("hierarchy-alert-item-l750")).toBeNull();
  await click("hierarchy-diagram-btn-evenements-recents-qui-conce");
  expect(params().get("hierarchyLink")).toBe(id(66) + ":" + id(21));
});
it("HP04 [61,62] Extension puis condensation de la page, avec contrôle du contenu", async () => {
  await panel();
  expect(screen.getAllByTestId(tile)).toHaveLength(3);
  await click(P + "developper-cette-page");
  expect(screen.getAllByTestId(tile)).toHaveLength(6);
  expect(el(graph)).toHaveTextContent("Personne 26");
  await click(P + "vue-condensee");
  expect(screen.getAllByTestId(tile)).toHaveLength(3);
  expect(el(graph)).not.toHaveTextContent("Personne 26");
});
it("HP05 [64,65] L’organisation repliée se déploie puis se referme, le graphe suit", async () => {
  await panel({ fold: true });
  const label = "hierarchy-disclosure-agent-charge-n-2-n-1-n";
  expect(el("overview-organization")).not.toHaveAttribute("open");
  await reveal(label, true);
  expect(el(graph)).toBeVisible();
  await reveal(label, false);
  expect(el("overview-organization")).not.toHaveAttribute("open");
  expect(el(graph)).not.toBeVisible();
});
it("HP06 [66,67] Relance sur échec de la liste puis actualisation manuelle", async () => {
  const { bus, refresh } = await panel({ failList: true });
  await click("hierarchy-query-item-l889-retry");
  expect(await key(graph)).toBeVisible();
  expect(bus.queries("ListAgents")).toHaveLength(2);
  await click(P + "actualiser");
  await settle();
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(bus.queries("ListAgents")).toHaveLength(3);
  expect(el(graph)).toBeVisible();
});
it("HP07 [68] Une sélection directe indisponible se ferme en préservant les paramètres indépendants", async () => {
  const { bus } = await panel({ deep: "&agent=" + id(99) });
  expect(await key("hierarchy-direct-agent-missing")).toBeVisible();
  expect(bus.queries("GetAgent")[0]?.request.payload.agent_id).toBe(id(99));
  await click(P + "fermer-la-selection");
  expect(has("hierarchy-direct-agent-missing")).toBeNull();
  expect(params().get("agent")).toBeNull();
  expect(params().get("autre")).toBe("ok");
});
it("HP08 [69,70] Au démarrage, aide des trois niveaux puis création du responsable", async () => {
  const { create } = await panel({ compact: true, empty: true });
  const title = "hierarchy-disclosure-comprendre-les-niveaux-n-2-n";
  await reveal(title, true);
  expect(el("hierarchy-view-definir-l-objectif-et-l-orga")).toHaveTextContent("N+1");
  await reveal(title, false);
  await click(P + "ajouter-un-agent");
  expect(create).toHaveBeenCalledExactlyOnceWith("N+2");
});
it("HP09 [71] Chaque bouton du démarrage étendu cible le niveau attendu", async () => {
  const { create } = await panel({ empty: true });
  for (const btn of screen.getAllByTestId(P + "ajouter-un-agent-2")) fireEvent.click(btn);
  expect(create.mock.calls).toEqual([["N+2"], ["N+1"], ["N"]]);
});
it("HP10 [72,73] La navigation charge le bon curseur et remet la sélection à zéro", async () => {
  const { bus } = await panel();
  expect(el(P + "agents-precedents")).toBeDisabled();
  fireEvent.click(must(screen.getAllByTestId(tile)[1]));
  expect(params().get("agent")).toBe(id(22));
  await click(P + "agents-suivants");
  await settle();
  expect(el(graph)).toHaveTextContent("Soleil");
  expect(params().get("agent")).toBeNull();
  expect(el(P + "agents-suivants")).toBeDisabled();
  await click(P + "agents-precedents");
  await settle();
  expect(el(graph)).toHaveTextContent("Personne 21");
  expect(bus.queries("ListAgents").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "sud",
    undefined,
  ]);
});
it("HP11 [74,75,76,77] Un événement générique est détaillé, inspecté, transmis à son espace puis au journal", async () => {
  const { activity, related } = await panel({ fold: true });
  await click(P + "voir-le-journal");
  expect(activity).toHaveBeenCalledOnce();
  const summary = await reveal("hierarchy-disclosure-type-de-l-evenement", true);
  expect(summary.parentElement).toHaveTextContent("ReleveTermine");
  await click(P + "ouvrir");
  expect(related.mock.calls[0]?.[0].envelope.event_id).toBe(item.event_id);
  await click(P + "item-l1104");
  expect(params().get("hierarchyEvent")).toBe(item.event_id);
  expect(el("overview-organization")).toHaveAttribute("open");
  expect(el("hierarchy-inspector")).toBeVisible();
});
it("HP12 [] Après une panne de la deuxième page de recherche, la première demeure exploitable et la seconde se recharge", async () => {
  await panel({ errPage: true });
  const search = P + "rechercher-sur-tout-le-proje";
  await click(search);
  expect(await key("hierarchy-alert-item-l730")).toBeVisible();
  expect(el(graph)).toHaveTextContent("Personne 21");
  await click(search);
  await settle();
  expect(has("hierarchy-alert-item-l730")).toBeNull();
  await pick("hierarchy-field-rechercher-un-agent", /Soleil/);
  expect(el("hierarchy-inspector")).toHaveTextContent("Soleil");
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("HP13 [] Les liens de graphe incomplets sont écartés sans inventer d’agent, les liens valides restent inspectables", async () => {
  for (const bad of ["abc", ":sans-parent", "sans-enfant:"]) {
    await panel({ deep: "&hierarchyLink=" + bad });
    expect(has("hierarchy-inspector")).toBeNull();
    expect(params().has("hierarchyLink")).toBe(false);
    cleanup();
  }
  const link = id(66) + ":" + id(21);
  await panel({ missing: true, deep: "&hierarchyLink=" + link });
  expect(el("hierarchy-inspector")).toHaveTextContent("Personne 21");
  expect(params().get("hierarchyLink")).toBe(link);
});
it("HP14 [] L’historique passe d’un lien à l’événement demandé puis à une sélection vide", async () => {
  await panel({ missing: true });
  const go = async (s: string) => {
    act(() => {
      history.replaceState(null, "", "/?autre=ok" + s);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await settle();
  };
  await go("&hierarchyLink=" + id(66) + ":" + id(21));
  expect(el("hierarchy-inspector")).toHaveTextContent("Personne 21");
  await go("&hierarchyEvent=" + item.event_id);
  expect(el("hierarchy-inspector")).toBeVisible();
  expect(params().get("hierarchyEvent")).toBe(item.event_id);
  await go("&hierarchyEvent=" + id(999));
  expect(has("hierarchy-inspector")).toBeNull();
  await go("");
  expect(params().get("hierarchyEvent")).toBeNull();
});
it("HP15 [] Une saisie non vide déclenche la recherche globale des agents sans clic préalable", async () => {
  const { bus } = await panel();
  const input = "hierarchy-field-rechercher-un-agent-input";
  const user = userEvent.setup();
  await user.click(el(input));
  await user.type(el(input), "Soleil");
  await settle();
  expect(bus.queries("ListAgents").some((x) => x.request.payload.opaque_cursor === "sud")).toBe(
    true,
  );
  expect(await screen.findByRole("option", { name: /Soleil/ })).toBeVisible();
});
it("HP16 [] Les ascendants paginés dédupliqués rendent visibles parent et grand-parent", async () => {
  const grand = person(67, "Aïcha", "N+2"),
    manager = { ...person(66, "Camille", "N+1"), organization_parent_id: id(67) };
  const bus = new FixtureTransport({
    queries: {
      ListAgents: ({ payload, project_id }) =>
        project_id === null
          ? payload.opaque_cursor
            ? q({ items: [manager, grand] })
            : q({ items: [manager], next_cursor: "ancetres" })
          : q({ items: [{ ...person(21, "Leila"), organization_parent_id: id(66) }] }),
      GetActivitySnapshot: q({ recent_events: [] }),
      ListInvocations: q({ items: [] }),
    },
  });
  render(
    <HierarchyPanel transport={bus} enabled projectId={project} attempt={0} onRefresh={vi.fn()} />,
  );
  await settle();
  expect(el(graph)).toHaveTextContent("Aïcha");
  expect(screen.getAllByTestId(tile)).toHaveLength(3);
  expect(bus.queries("ListAgents").at(-1)?.request.payload.opaque_cursor).toBe("ancetres");
});
