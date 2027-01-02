// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OvptGuidedTour } from "../components/tour/OvptGuidedTour";
import {
  isTourCompleted,
  setTourCompleted,
  type OvptTourStep,
  type TourPlacement,
} from "../components/tour/tour-types";
const product = "unleash-fixture";
const get = (s: string) => screen.getByTestId("ovpt-tour-" + s);
const hit = (s: string) => fireEvent.click(get(s));
const phase = () => get("popover").getAttribute("data-step-id");
const step = (id: string, options: Partial<OvptTourStep> = {}): OvptTourStep => ({
  id,
  titleKey: id,
  bodyKey: "Détail " + id,
  ...options,
});
const normal = [step("a"), step("b")];
beforeEach(() => {
  setTourCompleted(product, false);
});
afterEach(() => {
  setTourCompleted(product, false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function mount(steps: OvptTourStep[], role = "reader") {
  const close = vi.fn(),
    complete = vi.fn();
  const view = (route = "/overview", paused = false, open = true) => (
    <OvptGuidedTour
      productKey={product}
      steps={steps}
      activeRole={role}
      currentRoute={route}
      isOpen={open}
      paused={paused}
      onClose={close}
      onComplete={complete}
      t={(s) => s}
    />
  );
  const h = render(view());
  return {
    close,
    complete,
    show: (route: string, paused = false, open = true) => {
      h.rerender(view(route, paused, open));
    },
  };
}
for (const [code, button] of [
  ["TO01", "close"],
  ["TO02", "skip"],
] as const) {
  it(
    code +
      " · Interrompre la visite par " +
      button +
      " enregistre sa fermeture sans prétendre au parcours complet",
    () => {
      const flags = mount(normal);
      expect(isTourCompleted(product)).toBe(false);
      hit(button);
      expect(flags.close).toHaveBeenCalledOnce();
      expect(flags.complete).not.toHaveBeenCalled();
      expect(isTourCompleted(product)).toBe(true);
      flags.show("/overview", false, false);
      expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
    },
  );
}
it("TO03 · Le rôle sélectionne les étapes et la fin explicite déclenche les deux rappels une seule fois", () => {
  const enter = vi.fn();
  const flow = mount([
    step("a", { roles: ["author"] }),
    step("b", { roles: ["all"], onEnter: enter }),
    step("c", { roles: ["reader"] }),
  ]);
  expect(phase()).toBe("b");
  expect(enter).toHaveBeenCalledOnce();
  hit("next");
  expect(phase()).toBe("c");
  hit("prev");
  expect(phase()).toBe("b");
  expect(enter).toHaveBeenCalledTimes(2);
  hit("next");
  hit("next");
  expect(flow.close).toHaveBeenCalledOnce();
  expect(flow.complete).toHaveBeenCalledOnce();
  expect(isTourCompleted(product)).toBe(true);
});
it("TO04 · Une pause explicite conserve l’étape mais une réouverture redémarre la visite", () => {
  const flow = mount(normal);
  hit("next");
  expect(phase()).toBe("b");
  flow.show("/workflows", true);
  expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
  flow.show("/workflows");
  expect(phase()).toBe("b");
  flow.show("/workflows", false, false);
  flow.show("/workflows");
  expect(phase()).toBe("a");
});
it("TO05 · Un dialogue visible suspend la visite jusqu’à sa fermeture puis rétablit le même contenu", async () => {
  function Host() {
    const [dialog, setDialog] = useState(false);
    return (
      <>
        <button
          type="button"
          data-testid="mode"
          onClick={() => {
            setDialog(!dialog);
          }}
        >
          Document
        </button>
        {dialog && (
          <div role="dialog" aria-modal="true">
            Édition
          </div>
        )}
        <OvptGuidedTour productKey={product} steps={normal} isOpen onClose={vi.fn()} t={(s) => s} />
      </>
    );
  }
  render(<Host />);
  hit("next");
  fireEvent.click(screen.getByTestId("mode"));
  await waitFor(() => {
    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
  });
  fireEvent.click(screen.getByTestId("mode"));
  await waitFor(() => {
    expect(phase()).toBe("b");
  });
});
it("TO06 · Un dialogue caché dans le DOM ne doit pas suspendre la visite", async () => {
  render(
    <div hidden>
      <section role="dialog" aria-modal="true">
        Édition masquée
      </section>
    </div>,
  );
  const flow = mount(normal);
  await act(async () => {
    await Promise.resolve();
  });
  expect(flow.close).not.toHaveBeenCalled();
  expect(screen.queryByTestId("ovpt-guided-tour") !== null).toBe(true);
});
it("TO07 · Une saisie non vide déclenche une seule progression même si plusieurs changements arrivent avant confirmation", () => {
  vi.useFakeTimers();
  render(<input id="title" data-testid="title" />);
  mount([
    step("a", { target: "#title", hintKey: "saisir", reactiveTrigger: { type: "input" } }),
    step("b"),
    step("c"),
  ]);
  const field = screen.getByTestId("title");
  fireEvent.keyDown(field, { key: "ArrowRight" });
  expect(phase()).toBe("a");
  fireEvent.input(field, { target: { value: "  " } });
  act(() => {
    vi.advanceTimersByTime(250);
  });
  expect(phase()).toBe("a");
  fireEvent.input(field, { target: { value: "M" } });
  fireEvent.input(field, { target: { value: "Mai" } });
  expect(get("action-status")).toHaveClass("is-done");
  act(() => {
    vi.advanceTimersByTime(220);
  });
  expect(phase()).toBe("b");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(phase()).toBe("a");
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(phase()).toBe("b");
});
it("TO08 · Un deuxième clic rapide sur une cible de repli ne saute pas l’étape suivante", () => {
  vi.useFakeTimers();
  render(
    <button type="button" id="fallback">
      Démarrer
    </button>,
  );
  mount([
    step("a", {
      target: "#indisponible",
      fallbackTarget: "#fallback",
      reactiveTrigger: { type: "click" },
      hintKey: "ouvrir",
    }),
    step("b"),
    step("c"),
  ]);
  const target = screen.getByText("Démarrer");
  fireEvent.click(target);
  fireEvent.click(target);
  act(() => {
    vi.advanceTimersByTime(250);
  });
  expect(phase()).toBe("b");
});
it("TO09 · Le changement de route ne doit pas réagir à un simple fragment de mot dans une autre destination", () => {
  vi.useFakeTimers();
  const flow = mount([
    step("a", { reactiveTrigger: { type: "route", match: "/reports" } }),
    step("b"),
  ]);
  flow.show("/reports-preview");
  act(() => {
    vi.advanceTimersByTime(240);
  });
  expect(phase()).toBe("a");
});
it("TO10 · Un changement de rubrique validé fait avancer la visite et le retour retrouve l’étape précédente", () => {
  vi.useFakeTimers();
  const flow = mount([
    step("a", { reactiveTrigger: { type: "route", match: /^\/reports(?:\/|$)/ } }),
    step("b"),
  ]);
  flow.show("/reports-preview");
  act(() => {
    vi.advanceTimersByTime(240);
  });
  expect(phase()).toBe("a");
  flow.show("/reports");
  act(() => {
    vi.advanceTimersByTime(240);
  });
  expect(phase()).toBe("b");
  hit("prev");
  expect(phase()).toBe("a");
});
it("TO11 · L’arrivée différée du panneau demandé fait avancer la visite", async () => {
  vi.useFakeTimers();
  mount([step("a", { reactiveTrigger: { type: "selector", selector: "#report" } }), step("b")]);
  await act(async () => {
    render(<div id="report">Rapport prêt</div>);
    await Promise.resolve();
  });
  act(() => {
    vi.advanceTimersByTime(230);
  });
  expect(phase()).toBe("b");
});
it("TO12 · Un panneau toujours masqué ne doit pas signaler l’action accomplie", async () => {
  vi.useFakeTimers();
  render(
    <div hidden id="report">
      Rapport indisponible
    </div>,
  );
  mount([step("a", { reactiveTrigger: { type: "selector", selector: "#report" } }), step("b")]);
  await act(async () => {
    await Promise.resolve();
  });
  act(() => {
    vi.advanceTimersByTime(230);
  });
  expect(phase()).toBe("a");
});
function geometry(x: number, y: number, width: number, height: number) {
  const target = document.createElement("button");
  target.id = "landmark";
  target.type = "button";
  document.body.appendChild(target);
  vi.spyOn(target, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(x, y, width, height),
  );
  const scroll = vi.spyOn(target, "scrollIntoView").mockImplementation(() => undefined);
  return { target, scroll };
}
const positions: readonly [string, TourPlacement, number, number, number, number, TourPlacement][] =
  [
    ["TO13", "bottom", 200, 80, 1280, 720, "bottom"],
    ["TO14", "bottom", 300, 655, 1280, 720, "top"],
    ["TO15", "left", 22, 260, 1280, 720, "right"],
    ["TO16", "right", 1100, 230, 1280, 720, "left"],
    ["TO17", "top", 20, 42, 390, 844, "bottom"],
    ["TO18", "right", 220, 110, 390, 844, "bottom"],
    ["TO19", "left", 80, 410, 390, 500, "center"],
    ["TO20", "bottom", 30, 180, 1440, 330, "right"],
    ["TO21", "top", 78, 150, 390, 330, "center"],
    ["TO22", "right", 90, 171, 390, 330, "center"],
  ];
for (const [code, wanted, x, y, vw, vh, expected] of positions) {
  it(
    code +
      " · Une cible visible à " +
      String(x) +
      "," +
      String(y) +
      " dans " +
      String(vw) +
      "×" +
      String(vh) +
      " se place en " +
      expected,
    () => {
      vi.stubGlobal("innerWidth", vw);
      vi.stubGlobal("innerHeight", vh);
      const { target, scroll } = geometry(x, y, 100, 30);
      try {
        mount([step("a", { placement: wanted, target: "#landmark", calloutKey: "À lire" })]);
        fireEvent(window, new Event("resize"));
        expect(scroll).toHaveBeenCalledOnce();
        expect(get("popover")).toHaveClass("ovpt-tour-placement-" + expected);
        expect(get("spotlight").style.getPropertyValue("--ovpt-tour-spot-left")).toBe(
          String(Math.max(x - 6, 4)) + "px",
        );
        expect(get("spotlight").style.getPropertyValue("--ovpt-tour-spot-width")).toBe("112px");
        expect(get("callout")).toHaveTextContent("À lire");
      } finally {
        target.remove();
      }
    },
  );
}
it("TO23 · Le projecteur initial reçoit une surface sans nécessiter un premier redimensionnement", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const { target } = geometry(99, 203, 100, 38);
  try {
    mount([step("a", { target: "#landmark", placement: "top" })]);
    expect(get("spotlight").style.getPropertyValue("--ovpt-tour-spot-width")).toBe("112px");
  } finally {
    target.remove();
  }
});
it("TO24 · Une cible proche du bord droit conserve le projecteur à l’intérieur des limites du téléphone", () => {
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 844);
  const { target } = geometry(330, 260, 60, 40);
  try {
    mount([step("a", { target: "#landmark" })]);
    fireEvent(window, new Event("resize"));
    const value = (key: string) =>
      Number.parseInt(get("spotlight").style.getPropertyValue("--ovpt-tour-spot-" + key), 10);
    expect(value("left") + value("width")).toBeLessThanOrEqual(390);
  } finally {
    target.remove();
  }
});
