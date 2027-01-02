// SPDX-License-Identifier: Apache-2.0
// Gestes de navigation et de sélection DOM seuls. Le presse-papiers est absent.
// Aucun contenu d’aide n’est collecté et aucune commande n’est envoyée.
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import { ToastProvider } from "../components/ui/ToastProvider";
const first = "remote-access-wizard-btn-etat-de-la-connexion",
  second = "remote-access-wizard-btn-guide-d-appairage",
  copy = "remote-access-wizard-btn-copier-la-commande-d-appaira",
  manual = "remote-select-command";
const get = (id: string) => screen.getByTestId(id);
const hit = (id: string) => fireEvent.click(get(id));
const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  window.getSelection()?.removeAllRanges();
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  if (previous) Object.defineProperty(navigator, "clipboard", previous);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});
function renderHelp() {
  return render(
    <ToastProvider>
      <RemoteAccessWizard />
    </ToastProvider>,
  );
}
it("GD01 · Les deux onglets de documentation rendent une seule étape active et retirent les contrôles du volet quitté", () => {
  renderHelp();
  expect(get(first)).toHaveAttribute("aria-current", "step");
  expect(screen.queryByTestId(manual) === null).toBe(true);
  hit(second);
  expect(get(second)).toHaveAttribute("aria-current", "step");
  expect(get(first)).not.toHaveAttribute("aria-current");
  expect(get(manual)).toBeEnabled();
  hit(first);
  expect(get(first)).toHaveAttribute("aria-current", "step");
  expect(get(second)).not.toHaveAttribute("aria-current");
  expect(screen.queryByTestId(manual) === null).toBe(true);
});
it("GD02 · Sans presse-papiers une tentative laisse une sélection locale récupérable et un retour visible", () => {
  renderHelp();
  hit(second);
  const current = window.getSelection();
  expect(navigator.clipboard).toBeUndefined();
  expect(current?.rangeCount).toBe(0);
  hit(copy);
  expect(screen.queryByTestId("remote-copy-feedback") !== null).toBe(true);
  expect(current?.rangeCount).toBe(1);
  expect(current?.isCollapsed).toBe(false);
  current?.removeAllRanges();
  hit(manual);
  expect(current?.rangeCount).toBe(1);
  expect(current?.isCollapsed).toBe(false);
});
it("GD03 · L’aide demeure quittable quand le navigateur n’expose pas de sélection de texte", () => {
  renderHelp();
  hit(second);
  vi.spyOn(window, "getSelection").mockReturnValue(null);
  hit(manual);
  hit(first);
  expect(get(first)).toHaveAttribute("aria-current", "step");
  expect(screen.queryByTestId(copy) === null).toBe(true);
});
