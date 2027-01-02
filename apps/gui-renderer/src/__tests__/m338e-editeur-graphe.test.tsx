// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { setActiveLocale } from "../i18n";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import type { WorkflowGraphData } from "../components/workflows/workflowGraphModel";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const key = (id: string) => "workflow-graph-" + id;
const el = (id: string) => screen.getByTestId(key(id));
const hit = (id: string) => fireEvent.click(el(id));
const nodes = () => screen.getAllByTestId(key("btn-node-label-workflow-node-kin"));
const edge = () => el("btn-from-label-to-label-edge-lab");
const canvas = () => present(document.querySelector<HTMLDivElement>(".workflow-graph-canvas"));
const zoom = () => parseFloat(el("btn-p0-reinitialiser-la-vue-du-g").textContent);
const graph = (current = 1, target = "article", state = "observed_success"): WorkflowGraphData => ({
  nodes: [
    { id: "start", kind: "input", label: "Arrivée", row: 0, column: 0 },
    {
      id: "a",
      kind: "action",
      label: "Extraction",
      row: 0,
      column: 5,
      state: current === 1 ? "running" : "succeeded",
      technical: {
        id: "article",
        action_id: "observation",
        definition_node_id: target,
        action_type: "demo.data.observe",
        state,
        duration_ms: 14,
        outputs: { titre: "Retour client", compteur: 7 },
      },
      inputs: { montant: { source: "literal", value: "1,20" } },
    },
    {
      id: "b",
      kind: "task",
      label: "Vérification",
      row: 1,
      column: 5,
      state: current === 2 ? "running" : "queued",
    },
    { id: "c", kind: "output", label: "Livraison", row: 2, column: 10 },
  ],
  edges: [
    {
      from: "a",
      to: "b",
      label: "Transfert",
      bindings: [{ input: "résultat", path: "/results/article/value" }],
    },
  ],
});
const mount = (data: WorkflowGraphData = graph()) => {
  const select = vi.fn();
  const view = (rows: WorkflowGraphData) => (
    <WorkflowGraph graph={rows} title="Dossier" onSelectionChange={select} />
  );
  const ctx = render(view(data));
  return {
    select,
    update: (s: WorkflowGraphData) => {
      ctx.rerender(view(s));
    },
  };
};
it("GR01 [133 136 143] consulter la donnée observée et les détails de la même action", () => {
  mount();
  fireEvent.click(present(nodes()[1]));
  const pane = el("inspector");
  expect(pane).toHaveTextContent("Extraction");
  hit("disclosure-sorties-observees");
  expect(el("disclosure-sorties-observees").closest("details")?.open).toBe(true);
  expect(within(pane).getByText("Retour client")).toBeVisible();
  expect(pane).toHaveTextContent("14 ms");
  hit("disclosure-technical-details");
  expect(el("disclosure-technical-details").closest("details")?.open).toBe(true);
  hit("disclosure-sorties-observees");
  expect(within(pane).getByText("Retour client")).not.toBeVisible();
});
it.each([
  ["autre", "observed_success"],
  ["article", "dispatching"],
])("GR02 [133] aucune sortie importée sur cible %s, état %s", (name, state) => {
  mount(graph(1, name, state));
  fireEvent.click(present(nodes()[1]));
  expect(screen.queryByTestId(key("disclosure-sorties-observees"))).toBeNull();
});
it("GR03 [134] clavier défile de 80 px dans chaque sens, les autres frappes restent libres", () => {
  mount();
  const p = canvas();
  p.scrollLeft = 0;
  p.scrollTop = 0;
  fireEvent.keyDown(p, { key: "ArrowRight" });
  expect(p.scrollLeft).toBe(80);
  fireEvent.keyDown(p, { key: "ArrowDown" });
  expect(p.scrollTop).toBe(80);
  fireEvent.keyDown(p, { key: "ArrowUp" });
  fireEvent.keyDown(p, { key: "ArrowLeft" });
  expect([p.scrollLeft, p.scrollTop]).toEqual([0, 0]);
  expect(fireEvent.keyDown(p, { key: "Home" })).toBe(true);
});
const pointer = (
  target: Element,
  event: string,
  id: number,
  x: number,
  y: number,
  kind = "mouse",
) => {
  const e = new MouseEvent(event, { button: 0, bubbles: true, clientX: x, clientY: y });
  Object.defineProperties(e, { pointerId: { value: id }, pointerType: { value: kind } });
  fireEvent(target, e);
};
it("GR04 [134] le glissement distingue le pointeur actif et cesse après relâchement ou capture perdue", () => {
  mount();
  const p = canvas();
  const capture = vi.fn();
  p.setPointerCapture = capture;
  p.hasPointerCapture = vi.fn(() => true);
  const release = vi.fn();
  p.releasePointerCapture = release;
  p.scrollLeft = 80;
  p.scrollTop = 90;
  pointer(p, "pointerdown", 4, 10, 20, "touch");
  pointer(present(nodes()[0]), "pointerdown", 4, 10, 20);
  expect(capture).not.toHaveBeenCalled();
  pointer(p, "pointerdown", 2, 30, 40);
  expect(capture).toHaveBeenCalledWith(2);
  pointer(p, "pointermove", 1, 15, 20);
  expect(p.scrollLeft).toBe(80);
  pointer(p, "pointermove", 2, 10, 15);
  expect([p.scrollLeft, p.scrollTop]).toEqual([100, 115]);
  pointer(p, "pointerup", 2, 20, 20);
  expect(release).toHaveBeenLastCalledWith(2);
  pointer(p, "pointermove", 2, 0, 0);
  expect(p.scrollTop).toBe(115);
  pointer(p, "pointerdown", 3, 20, 20);
  pointer(p, "lostpointercapture", 3, 20, 20);
  pointer(p, "pointermove", 3, 0, 0);
  expect(p.scrollLeft).toBe(100);
});
it.each(["Enter", " ", "click"])(
  "GR05 [135 142] la liaison sélectionnée par %s présente deux extrémités et la bonne référence puis se ferme",
  (keyName) => {
    const { select } = mount();
    const link = edge();
    fireEvent.focus(link);
    fireEvent.mouseEnter(link);
    fireEvent.keyDown(link, { key: "Tab" });
    expect(screen.queryByTestId(key("inspector"))).toBeNull();
    if (keyName === "click") fireEvent.click(link);
    else fireEvent.keyDown(link, { key: keyName });
    expect(el("inspector")).toHaveTextContent("Extraction");
    expect(el("inspector")).toHaveTextContent("Vérification");
    expect(el("inspector")).toHaveTextContent("/results/article/value");
    expect(select).toHaveBeenLastCalledWith(null);
    hit("btn-close");
    expect(screen.queryByTestId(key("inspector"))).toBeNull();
    expect(link).toHaveFocus();
  },
);
it("GR06 [136 142] navigation spatiale parmi les nœuds, restauration du focus après Échap", () => {
  const { select } = mount();
  const list = nodes();
  present(list[0]).focus();
  for (const [a, dir, b] of [
    [0, "ArrowRight", 1],
    [1, "ArrowDown", 2],
    [2, "ArrowUp", 1],
    [1, "ArrowLeft", 0],
    [0, "ArrowLeft", 0],
  ] as const) {
    fireEvent.keyDown(present(list[a]), { key: dir });
    expect(list[b]).toHaveFocus();
  }
  fireEvent.click(present(list[1]));
  expect(select).toHaveBeenCalledWith("a");
  expect(el("inspector")).toHaveFocus();
  fireEvent.keyDown(el("inspector"), { key: "Escape" });
  expect(list[1]).toHaveFocus();
  expect(select).toHaveBeenLastCalledWith(null);
});
it("GR07 [137 138 139 140] agrandit, réduit, limite aux bornes, réinitialise et ajuste à la largeur disponible", () => {
  mount();
  expect(zoom()).toBe(100);
  for (let i = 0; i < 20; i++) hit("btn-item-l1086");
  expect(zoom()).toBe(200);
  expect(el("btn-item-l1086")).toBeDisabled();
  for (let i = 0; i < 30; i++) hit("btn-item-l1058");
  expect(zoom()).toBe(20);
  expect(el("btn-item-l1058")).toBeDisabled();
  hit("btn-p0-reinitialiser-la-vue-du-g");
  expect(zoom()).toBe(100);
  Object.defineProperties(canvas(), {
    clientWidth: { configurable: true, value: 85 },
    clientHeight: { configurable: true, value: 200 },
  });
  hit("btn-ajuster-a-la-vue");
  expect(zoom()).toBe(20);
  expect(el("alert-vue-partielle-a-20-centree-s")).toBeVisible();
  Object.defineProperties(canvas(), {
    clientWidth: { value: 9000 },
    clientHeight: { value: 4000 },
  });
  hit("btn-ajuster-a-la-vue");
  expect(zoom()).toBe(100);
  expect(screen.queryByTestId(key("alert-vue-partielle-a-20-centree-s"))).toBeNull();
});
it("GR08 [141] figer puis reprendre le suivi repositionne le graphe sur la nouvelle étape", () => {
  const { update } = mount();
  const p = canvas();
  const scroll = vi.fn();
  p.scrollTo = scroll;
  hit("follow-toggle");
  update(graph(2));
  expect(scroll).not.toHaveBeenCalled();
  hit("follow-toggle");
  expect(scroll).toHaveBeenCalledOnce();
  expect((scroll.mock.calls[0]?.[0] as ScrollToOptions).top).toBeGreaterThan(0);
});
it("GR09 [144 145] choix dans la liste accessible et restitution du focus à la ligne", () => {
  const { select } = mount();
  const header = el("disclosure-liste-accessible-des-etapes");
  fireEvent.click(header);
  expect(header.closest("details")?.open).toBe(true);
  const b = present(screen.getAllByTestId(key("btn-item-l1258"))[2]);
  fireEvent.click(b);
  expect(select).toHaveBeenLastCalledWith("b");
  expect(b).toHaveAttribute("aria-pressed", "true");
  expect(el("inspector")).toHaveTextContent("Vérification");
  hit("btn-close");
  expect(b).toHaveFocus();
  fireEvent.click(header);
  expect(header.closest("details")?.open).toBe(false);
});
it("GR10 [141] reprendre le suivi recentre aussi si le nœud actif n’a pas changé depuis le défilement manuel", () => {
  mount();
  const p = canvas();
  hit("follow-toggle");
  p.scrollLeft = 0;
  p.scrollTop = 0;
  hit("follow-toggle");
  expect(p.scrollLeft).toBeGreaterThan(0);
});
it("GR11 [141] le bouton de suivi français ne subsiste pas en anglais", () => {
  setActiveLocale("en");
  mount();
  expect(el("follow-toggle")).not.toHaveTextContent("Figer la vue");
});
it("GR12 [134] le relâchement d’un doigt étranger ne met pas fin au glissement de la souris", () => {
  mount();
  const p = canvas();
  p.setPointerCapture = vi.fn();
  p.hasPointerCapture = vi.fn(() => false);
  p.scrollLeft = 70;
  pointer(p, "pointerdown", 4, 50, 5);
  pointer(p, "pointerup", 7, 20, 10, "touch");
  pointer(p, "pointermove", 4, 40, 5);
  expect(p.scrollLeft).toBe(80);
});

it("GR13 [135] quitter le lien ferme l’infobulle sauf si le lien a le focus clavier", () => {
  mount();
  const link = edge();
  fireEvent.mouseEnter(link);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Transfert");
  fireEvent.mouseLeave(link);
  expect(screen.queryByRole("tooltip")).toBeNull();
  act(() => {
    link.focus();
  });
  expect(link).toHaveFocus();
  expect(screen.getByRole("tooltip")).toHaveTextContent("Transfert");
  fireEvent.mouseLeave(link);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Transfert");
  fireEvent.blur(link);
  expect(screen.queryByRole("tooltip")).toBeNull();
});
it("GR14 [136 143] valeurs absentes, tentative sans numéro et message de fin restent distinguables dans la fiche", () => {
  const g = graph();
  const selected = {
    ...present(g.nodes[2]),
    inputs: { commentaire: "", manquant: null, parties: [1, true, "été"] },
    observation: { instances: 1, workers: 1, actions: 0 },
    technical: {
      instances: [{ step_id: "edition" }],
      terminal_observation: { message: "Attente terminée", state: "succeeded" },
    },
  };
  mount({
    ...g,
    truncated: true,
    nodes: [selected],
    edges: [{ from: "absent", to: "b", label: "Incomplète" }],
  });
  expect(screen.getByText(/Une partie du graphe est masquée/)).toBeVisible();
  expect(screen.queryByTestId(key("btn-from-label-to-label-edge-lab"))).toBeNull();
  fireEvent.click(present(nodes()[0]));
  const p = el("inspector");
  expect(p).toHaveTextContent("Tentative");
  expect(p).toHaveTextContent("Attente terminée");
  expect(p).toHaveTextContent("Durée non observée");
  expect(within(p).getByText("commentaire").nextElementSibling).toHaveTextContent("texte vide");
  expect(within(p).getByText("manquant").nextElementSibling).toHaveTextContent("—");
  expect(within(p).getByText("parties").nextElementSibling).toHaveTextContent("1 · true");
  fireEvent.keyDown(p, { key: "Tab" });
  expect(p).toBeVisible();
  hit("disclosure-technical-details");
  expect(el("disclosure-technical-details").closest("details")).toHaveAttribute("open");
});
it("GR15 [136] les deux exécutions d’action sont dénombrées puis décrites dans l’inspecteur", () => {
  const g = graph();
  mount({
    nodes: [
      {
        ...present(g.nodes[1]),
        observation: { instances: 0, workers: 0, actions: 2 },
        technical: {
          actions: [
            { action_id: "un", action_type: "lecture", state: "succeeded", duration_ms: 3 },
            { action_id: "deux", action_type: "bilan", state: "failed", duration_ms: 7 },
          ],
        },
      },
    ],
    edges: [],
  });
  expect(nodes()[0]).toHaveAccessibleDescription("2 actions");
  fireEvent.click(present(nodes()[0]));
  expect(el("inspector")).toHaveTextContent("3 ms");
  expect(el("inspector")).toHaveTextContent("7 ms");
});
it("GR16 [141] la reprise du suivi sous mouvement réduit ne lance aucun défilement progressif", () => {
  const prior = Object.getOwnPropertyDescriptor(window, "matchMedia");
  try {
    const { update } = mount();
    const scroll = vi.fn();
    canvas().scrollTo = scroll;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({ matches: query.includes("reduced-motion") }),
    });
    hit("follow-toggle");
    update(graph(2));
    hit("follow-toggle");
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: "auto" }));
  } finally {
    if (prior) Object.defineProperty(window, "matchMedia", prior);
    else Reflect.deleteProperty(window, "matchMedia");
  }
});
it("GR17 [140 144] un graphe vide ne propose ni étape fantôme ni fiche accessible", () => {
  const { update } = mount();
  fireEvent.click(present(nodes()[1]));
  expect(el("inspector")).toBeVisible();
  update({ nodes: [], edges: [] });
  expect(screen.queryByTestId(key("inspector"))).toBeNull();
  expect(screen.queryByTestId(key("disclosure-liste-accessible-des-etapes"))).toBeNull();
  hit("btn-ajuster-a-la-vue");
  expect(Number.isFinite(zoom())).toBe(true);
});
