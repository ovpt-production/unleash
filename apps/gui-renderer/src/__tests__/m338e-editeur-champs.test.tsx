// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import {
  WorkflowTextField,
  WorkflowGuardFields,
  WorkflowInputFields,
} from "../components/workflows/WorkflowNodeFields";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const key = (name: string) => "workflow-node-fields-" + name;
const get = (name: string) => screen.getByTestId(key(name));
const change = (e: Element, value: string) => fireEvent.change(e, { target: { value } });
const text = () => get("input-item-l143") as HTMLInputElement;
const scalar = () => get("input-label") as HTMLInputElement;
const type = () => get("select-item-l426");
function field(initial: unknown, guard = false, action = true) {
  const saved = vi.fn();
  function Mount() {
    const [v, set] = useState(initial);
    const write = (next: Record<string, unknown>) => {
      saved(next);
      set(next);
    };
    return guard ? (
      <WorkflowGuardFields value={v} onChange={write} />
    ) : (
      <WorkflowInputFields
        value={v}
        action={action}
        onChange={write}
        suggestions={[{ label: "Montant", value: "/input/amount" }]}
      />
    );
  }
  render(<Mount />);
  return saved;
}
it("NF01 [146] accepte un identifiant valide à Entrée et une seule fois après perte de focus", () => {
  const save = vi.fn();
  render(<WorkflowTextField label="Identifiant" commitOnBlur value="a" onChange={save} />);
  change(text(), "b-12");
  fireEvent.keyDown(text(), { key: "Enter", isComposing: true });
  expect(save).not.toHaveBeenCalled();
  fireEvent.keyDown(text(), { key: "Enter" });
  fireEvent.blur(text());
  expect(save.mock.calls).toEqual([["b-12"]]);
});
it.each(["", "ABC", "a__b", "a".repeat(129), "x."])(
  "NF02 [146] refuse la saisie erronée %s puis permet la correction",
  (bad) => {
    const save = vi.fn();
    render(<WorkflowTextField label="Identifiant" commitOnBlur value="initial" onChange={save} />);
    change(text(), bad);
    fireEvent.blur(text());
    expect(save).not.toHaveBeenCalled();
    expect(text()).toHaveAttribute("aria-invalid", "true");
    change(text(), "ok");
    fireEvent.blur(text());
    expect(save.mock.calls).toEqual([["ok"]]);
    expect(screen.queryByRole("alert")).toBeNull();
  },
);
it("NF03 [146] distingue doublon et annulation par retour au texte d’origine", () => {
  const save = vi.fn();
  render(
    <WorkflowTextField
      label="Étape"
      commitOnBlur
      value="premiere"
      validate={(s) => (s === "autre" ? "Déjà utilisée" : null)}
      onChange={save}
    />,
  );
  change(text(), "autre");
  fireEvent.keyDown(text(), { key: "Enter" });
  expect(screen.getByRole("alert")).toHaveTextContent("Déjà utilisée");
  change(text(), "premiere");
  fireEvent.blur(text());
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});
it.each(["0", "-1", "1.5", "6", ""])(
  "NF04 [146] conserve la borne originale pendant la saisie %s puis propage la borne exacte",
  (bad) => {
    const save = vi.fn();
    render(
      <WorkflowTextField
        label="Nombre"
        type="number"
        integer
        min={1}
        max={5}
        value={3}
        onChange={save}
      />,
    );
    change(text(), bad);
    expect(screen.getByRole("alert")).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    change(text(), "5");
    expect(save).toHaveBeenLastCalledWith("5");
  },
);
it("NF05 [147 148 149 150 151 153] modifie un terme inversé au milieu d’un groupe sans aplatir l’arbre", () => {
  const leaf = { op: "exists", path: "/input/ready" };
  const save = field(
    { op: "any", terms: [leaf, { op: "not", term: { op: "eq", path: "/input/ok", value: true } }] },
    true,
  );
  const fields = screen.getAllByTestId(key("input-item-l143"));
  change(present(fields[1]), "/input/chosen");
  change(get("select-label"), "false");
  change(present(screen.getAllByTestId(key("select-conservee"))[1]), "ne");
  expect(save).toHaveBeenLastCalledWith({
    op: "any",
    terms: [leaf, { op: "not", term: { op: "ne", path: "/input/chosen", value: false } }],
  });
});
it.each(["gt", "gte", "lt", "lte"])(
  "NF06 [149 151 154] comparaison numérique %s, seuil entier préservé et retour au test d’existence",
  (op) => {
    const save = field({ op: "eq", path: "/input/count", value: 7 }, true);
    change(get("select-conservee"), op);
    expect(save).toHaveBeenLastCalledWith({ op, path: "/input/count", value: 7 });
    change(scalar(), "12");
    fireEvent.blur(scalar());
    expect(save).toHaveBeenLastCalledWith({ op, path: "/input/count", value: 12 });
    change(get("select-conservee"), "exists");
    expect(save).toHaveBeenLastCalledWith({ op: "exists", path: "/input/count" });
  },
);
it("NF07 [149] garde une référence non scalaire au changement d’opérateur puis impose une base numérique", () => {
  const save = field({ op: "in", path: "/a", values: ["1", "2"] }, true);
  expect(screen.queryByTestId(key("input-label"))).toBeNull();
  change(get("select-conservee"), "eq");
  expect(save).toHaveBeenLastCalledWith({ op: "eq", path: "/a", value: true });
  change(get("select-conservee"), "lt");
  expect(save).toHaveBeenLastCalledWith({ op: "lt", path: "/a", value: 0 });
});
it("NF08 [152] consulte la structure et conserve tous ses champs quand le voisin change", () => {
  const json = { libelle: "Paris", nombre: 2 };
  const save = field({ lieu: json, mode: "A" }, false, false);
  const details = present(get("disclosure-donnee-structuree-conservee").closest("details"));
  fireEvent.click(get("disclosure-donnee-structuree-conservee"));
  expect(details.open).toBe(true);
  expect(within(details).getByText(/Paris/)).toBeVisible();
  change(scalar(), "B");
  expect(save).toHaveBeenLastCalledWith({ lieu: json, mode: "B" });
  fireEvent.click(get("disclosure-donnee-structuree-conservee"));
  expect(details.open).toBe(false);
});
it("NF09 [153 154 155 159] transitions de type et valeur envoyée dans le document d’action", () => {
  const save = field({ type: { source: "literal", value: "été" } });
  change(type(), "boolean");
  change(get("select-label"), "false");
  expect(save).toHaveBeenLastCalledWith({ type: { source: "literal", value: false } });
  change(type(), "null");
  expect(scalar()).toBeDisabled();
  expect(save).toHaveBeenLastCalledWith({ type: { source: "literal", value: null } });
  change(type(), "number");
  change(scalar(), "-");
  expect(scalar()).toHaveAttribute("aria-invalid", "true");
  fireEvent.blur(scalar());
  expect(screen.getByRole("alert")).toBeVisible();
  change(scalar(), "-1.75");
  fireEvent.blur(scalar());
  expect(save).toHaveBeenLastCalledWith({ type: { source: "literal", value: -1.75 } });
  change(type(), "string");
  change(scalar(), "0009");
  expect(save).toHaveBeenLastCalledWith({ type: { source: "literal", value: "0009" } });
});
it("NF10 [156 160] l’annulation du retrait restaure le type et les données de l’entrée unique", () => {
  const old = { achat: { source: "literal", value: [3, 4] } };
  const save = field(old);
  fireEvent.click(get("btn-retirer"));
  expect(save).toHaveBeenLastCalledWith({});
  fireEvent.click(get("btn-annuler-le-retrait"));
  expect(save).toHaveBeenLastCalledWith(old);
  expect(screen.queryByTestId(key("btn-annuler-le-retrait"))).toBeNull();
});
it("NF11 [157 158] remplace une source inconnue par un chemin puis une valeur littérale", () => {
  const save = field({ montant: { source: "collection", legacy: 2 } });
  const mode = get("select-conservee-2");
  expect(mode).toHaveValue("collection");
  change(mode, "path");
  expect(save).toHaveBeenLastCalledWith({ montant: { source: "path", path: "/input/" } });
  const input = get("field-donnee-pour-p0-input");
  change(input, "/input/final");
  fireEvent.blur(input);
  expect(save).toHaveBeenLastCalledWith({ montant: { source: "path", path: "/input/final" } });
  change(mode, "literal");
  expect(save).toHaveBeenLastCalledWith({ montant: { source: "literal", value: "" } });
});
it.each([true, false])(
  "NF12 [156 159 161 162] doublon, suppression puis réemploi du nom, mode action %s",
  (action) => {
    const save = field(
      { texte: action ? { source: "literal", value: "Ancien" } : "Ancien" },
      false,
      action,
    );
    const append = get("btn-ajouter-l-entree");
    change(text(), " texte ");
    expect(append).toBeDisabled();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(get("btn-retirer"));
    expect(append).toBeEnabled();
    fireEvent.click(append);
    expect(text()).toHaveValue("");
    expect(screen.queryByTestId(key("btn-annuler-le-retrait"))).toBeNull();
    change(scalar(), "Modifié");
    expect(save).toHaveBeenLastCalledWith({
      texte: action ? { source: "literal", value: "Modifié" } : "Modifié",
    });
  },
);
it("NF13 [146] n’arrondit pas un entier à la frappe si le champ ne peut pas représenter la valeur", () => {
  const save = vi.fn();
  render(
    <WorkflowTextField label="Limite" type="number" min={1} integer value={3} onChange={save} />,
  );
  change(text(), "9007199254740993");
  expect(save).not.toHaveBeenCalled();
  expect(text()).toHaveAttribute("aria-invalid", "true");
});
it("NF14 [154 159] le montant 9007199254740993 ne doit pas être transmis sous une autre valeur", () => {
  const save = field({ montant: { source: "literal", value: 0 } });
  change(scalar(), "9007199254740993");
  fireEvent.blur(scalar());
  expect(save).not.toHaveBeenCalled();
  expect(scalar()).toHaveAttribute("aria-invalid", "true");
});
it("NF15 [155] le type numérique est traduit dans le sélecteur anglais", () => {
  setActiveLocale("en");
  field({ x: 1 }, false, false);
  expect(type().querySelector('option[value="number"]')).toHaveTextContent(/^Number$/);
});
it("NF16 [146] le changement de valeur parente retire également l’erreur de l’ancien identifiant", () => {
  const save = vi.fn();
  const view = (id: string) => (
    <WorkflowTextField label="Nom" value={id} onChange={save} commitOnBlur />
  );
  const r = render(view("une"));
  change(text(), "A?");
  fireEvent.blur(text());
  expect(text()).toHaveAttribute("aria-invalid", "true");
  r.rerender(view("deux"));
  expect(text()).toHaveValue("deux");
  expect(text()).not.toHaveAttribute("aria-invalid");
  expect(text().validity.valid).toBe(true);
});

it.each([{ min: 0 }, { max: 5 }])(
  "NF17 [146] la borne décimale %j refuse la valeur vide, puis transmet intacte la quantité fractionnaire",
  (bounds) => {
    const save = vi.fn();
    render(
      <WorkflowTextField label="Quantité" type="number" value={3} onChange={save} {...bounds} />,
    );
    change(text(), "");
    expect(screen.getByRole("alert")).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    change(text(), "3.5");
    expect(save).toHaveBeenLastCalledWith("3.5");
  },
);
it("NF18 [146] le refus de validation native de l’identifiant empêche la propagation avant correction", () => {
  const save = vi.fn();
  render(<WorkflowTextField label="Étape" commitOnBlur value="avant" onChange={save} />);
  change(text(), "apres");
  text().pattern = "avant";
  fireEvent.blur(text());
  expect(save).not.toHaveBeenCalled();
  text().pattern = "apres";
  fireEvent.blur(text());
  expect(save).toHaveBeenCalledWith("apres");
});
