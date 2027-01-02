// SPDX-License-Identifier: Apache-2.0
import { useCallback, useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import {
  OvptDrawer,
  OvptModal,
  OvptSelect,
  OvptFileUpload,
  OvptToast,
  OvptTable,
} from "../components/ovpt-ui";
import { assertOvptUiRequiredTestIdContract } from "../components/ovpt-ui/ovpt-ui.contract";
import { SmartField } from "../components/SmartField";
import { FilterableSelect } from "../components/ui/FilterableSelect";

const get = (name: string) => screen.getByTestId(name);
const click = (s: string) => fireEvent.click(get(s));
const change = (s: string, value: string) => fireEvent.change(get(s), { target: { value } });
const press = (s: string, key: string) => fireEvent.keyDown(get(s), { key });
const opts: Array<{ value: string; label: string; description?: string; disabled?: boolean }> = [
  { value: "a", label: "Équipe Atlas", description: "Archives" },
  { value: "b", label: "Équipe bloquée", disabled: true },
  { value: "c", label: "Comptabilité", description: "Classement annuel" },
];
function Selection({ disabled = false, list = opts }: { disabled?: boolean; list?: typeof opts }) {
  const [value, setValue] = useState("a");
  return (
    <>
      <OvptSelect
        testId="selection"
        disabled={disabled}
        label="Équipe"
        value={value}
        onChange={setValue}
        searchable
        options={list}
        noResultsLabel="Aucune entrée"
      />
      <output data-testid="choice">{value}</output>
      <button type="button" data-testid="other">
        Ailleurs
      </button>
    </>
  );
}
it("UI01 · Le filtre, ses extrémités, le rebouclage et la confirmation évitent les choix indisponibles", async () => {
  render(<Selection />);
  const trigger = get("selection");
  trigger.focus();
  press("selection", "ArrowDown");
  await waitFor(() => {
    expect(get("selection-search")).toHaveFocus();
  });
  const active = () => document.getElementById(trigger.getAttribute("aria-activedescendant") ?? "");
  expect(active()).toBe(get("selection-option-a"));
  for (const [key, label] of [
    ["ArrowDown", "c"],
    ["ArrowDown", "a"],
    ["ArrowUp", "c"],
    ["Home", "a"],
    ["End", "c"],
  ] as const) {
    press("selection-search", key);
    expect(active()).toBe(get("selection-option-" + label));
  }
  change("selection-search", "annuel");
  expect(screen.queryByTestId("selection-option-a")).toBeNull();
  press("selection-search", "Enter");
  expect(get("choice")).toHaveTextContent("c");
  expect(trigger).toHaveTextContent("Comptabilité");
  expect(trigger).toHaveFocus();
  press("selection", "ArrowUp");
  await waitFor(() => {
    expect(get("selection-search")).toHaveFocus();
  });
  expect(get("selection-search")).toHaveValue("");
  fireEvent.mouseEnter(get("selection-option-b"));
  expect(active()).toBe(get("selection-option-c"));
  fireEvent.mouseEnter(get("selection-option-a"));
  expect(active()).toBe(get("selection-option-a"));
  click("selection-option-a");
  expect(get("choice")).toHaveTextContent("a");
  expect(trigger).toHaveFocus();
});
it("UI02 · Zéro résultat, aucune ligne active et fermeture extérieure conservent le choix précédent", async () => {
  const v = render(<Selection />);
  click("selection");
  await waitFor(() => {
    expect(get("selection-search")).toHaveFocus();
  });
  change("selection-search", "aucune-correspondance");
  expect(get("selection-empty")).toHaveTextContent("Aucune entrée");
  for (const key of ["Home", "End", "ArrowUp", "ArrowDown", "Enter"])
    press("selection-search", key);
  expect(get("choice")).toHaveTextContent("a");
  press("selection-search", "Escape");
  expect(get("selection")).toHaveFocus();
  v.rerender(<Selection list={opts.map((o) => ({ ...o, disabled: true }))} />);
  click("selection");
  press("selection-search", "ArrowDown");
  press("selection-search", "Enter");
  expect(get("selection")).not.toHaveAttribute("aria-activedescendant");
  fireEvent.mouseDown(get("other"));
  expect(get("selection")).toHaveAttribute("aria-expanded", "false");
  expect(get("choice")).toHaveTextContent("a");
});
it("UI03 · La mise en indisponibilité en cours de recherche ne valide pas une option restée ouverte", async () => {
  const v = render(<Selection />);
  click("selection");
  await waitFor(() => {
    expect(get("selection-search")).toHaveFocus();
  });
  v.rerender(<Selection disabled />);
  expect(get("selection")).toBeDisabled();
  const row = screen.queryByTestId("selection-option-c");
  if (row) fireEvent.click(row);
  expect(get("choice").textContent).toBe("a");
});
it("UI04 · Après une sélection clavier le changement de focus referme la liste sans la valider", async () => {
  render(<Selection />);
  const user = userEvent.setup();
  await user.click(get("selection"));
  await waitFor(() => {
    expect(get("selection-search")).toHaveFocus();
  });
  await user.keyboard("{ArrowDown}");
  for (let i = 0; i < 4 && document.activeElement !== get("other"); i += 1) await user.tab();
  expect(get("other")).toHaveFocus();
  expect(get("choice")).toHaveTextContent("a");
  expect(get("selection")).toHaveAttribute("aria-expanded", "false");
});
function Attachment({ many = false, disabled = false }: { many?: boolean; disabled?: boolean }) {
  const [names, setNames] = useState<string[]>([]),
    [errors, setErrors] = useState<string[]>([]);
  return (
    <>
      <OvptFileUpload
        testId="upload"
        label="Feuilles"
        buttonLabel="Parcourir"
        accept=".csv"
        multiple={many}
        disabled={disabled}
        maxSizeBytes={4}
        selectedFiles={names}
        onFilesSelected={(files) => {
          setNames(files.map((f) => f.name));
        }}
        onValidationError={(code, f) => {
          setErrors((prev) => [...prev, code + " " + f.name]);
        }}
      />
      <output data-testid="errors">{errors.join("|")}</output>
    </>
  );
}
const small = new File(["éé"], "four.csv"),
  other = new File(["é"], "two.csv"),
  large = new File(["ééé"], "six.csv");
function filesOf(...files: File[]) {
  return { length: files.length, item: (n: number) => files.at(n) ?? null };
}
it("UI05 · Le dépôt multiple garde l’ordre et la limite en octets, puis ignore la zone désactivée", () => {
  const v = render(<Attachment many />);
  fireEvent.dragOver(get("upload"));
  expect(get("upload")).toHaveAttribute("data-dragging", "true");
  fireEvent.dragLeave(get("upload"));
  expect(get("upload")).toHaveAttribute("data-dragging", "false");
  fireEvent.dragOver(get("upload"));
  fireEvent.drop(get("upload"), { dataTransfer: { files: filesOf(small, large, other) } });
  expect(get("upload")).toHaveAttribute("data-dragging", "false");
  expect(screen.getAllByRole("listitem").map((i) => i.textContent)).toEqual([
    "four.csv",
    "two.csv",
  ]);
  expect(get("errors")).toHaveTextContent("file-too-large six.csv");
  v.rerender(<Attachment many disabled />);
  fireEvent.dragOver(get("upload"));
  expect(get("upload")).toHaveAttribute("data-dragging", "false");
  fireEvent.drop(get("upload"), { dataTransfer: { files: filesOf(other) } });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
});
it("UI06 · Le bouton ouvre le sélecteur une fois et deux choix identiques déclenchent bien deux validations", () => {
  render(<Attachment />);
  const input = get("upload-input"),
    opened = vi.spyOn(input, "click");
  click("upload-trigger");
  expect(opened).toHaveBeenCalledOnce();
  opened.mockRestore();
  fireEvent.change(input, { target: { files: filesOf() } });
  expect(screen.queryByTestId("upload-files")).toBeNull();
  fireEvent.change(input, { target: { files: filesOf(small) } });
  expect(get("upload-files")).toHaveTextContent("four.csv");
  for (let i = 0; i < 2; ++i) fireEvent.change(input, { target: { files: filesOf(large) } });
  expect(get("errors").textContent).toEqual("file-too-large six.csv|file-too-large six.csv");
  expect(input).toHaveValue("");
  expect(get("upload-files")).toHaveTextContent("four.csv");
});
it("UI07 · En mode fichier unique, le dépôt ne transmet pas deux documents distincts", () => {
  render(<Attachment />);
  expect(get("upload-input")).not.toHaveAttribute("multiple");
  fireEvent.drop(get("upload"), { dataTransfer: { files: filesOf(small, other) } });
  expect(screen.queryAllByRole("listitem").length).toBeLessThanOrEqual(1);
});
function Side({
  mode,
  backdrop = true,
  esc = true,
  stable = true,
}: {
  mode: "drawer" | "modal";
  backdrop?: boolean;
  esc?: boolean;
  stable?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [name, setName] = useState("");
  const close = useCallback(() => {
    setOpen(false);
  }, []);
  const View = mode === "drawer" ? OvptDrawer : OvptModal;
  return (
    <>
      <button
        type="button"
        data-testid="enter"
        onClick={() => {
          setOpen(true);
        }}
      >
        Ouvrir
      </button>
      <View
        testId="layer"
        open={open}
        onClose={
          stable
            ? close
            : () => {
                setOpen(false);
              }
        }
        title="Révision"
        closeLabel="Fermer"
        closeOnBackdrop={backdrop}
        closeOnEscape={esc}
      >
        <input
          data-testid="name"
          value={name}
          onChange={(e) => {
            setName(e.currentTarget.value);
          }}
        />
      </View>
      <button type="button" data-testid="after">
        Après
      </button>
    </>
  );
}
for (const [code, mode] of [
  ["UI08", "drawer"],
  ["UI09", "modal"],
] as const) {
  it(
    code +
      " · Une fermeture extérieure ou explicite restitue le focus et conserve le brouillon, " +
      mode,
    async () => {
      const user = userEvent.setup();
      const v = render(<Side mode={mode} />);
      await user.click(get("enter"));
      expect(get("layer-close")).toHaveFocus();
      await user.type(get("name"), "Été");
      click("layer-backdrop");
      expect(screen.queryByTestId("layer")).toBeNull();
      expect(get("enter")).toHaveFocus();
      await user.click(get("enter"));
      expect(get("name")).toHaveValue("Été");
      click("layer-close");
      expect(get("enter")).toHaveFocus();
      expect(screen.queryByTestId("layer")).toBeNull();
      v.rerender(<Side mode={mode} backdrop={false} esc={false} />);
      await user.click(get("enter"));
      click("layer-backdrop");
      await user.keyboard("{Escape}");
      expect(get("name")).toHaveValue("Été");
      click("layer-close");
      expect(get("enter")).toHaveFocus();
    },
  );
}
it("UI10 · La saisie dans une boîte contrôlée garde le focus quand le parent se met à jour", async () => {
  render(<Side mode="modal" stable={false} />);
  const user = userEvent.setup();
  await user.click(get("enter"));
  await user.type(get("name"), "Avril");
  expect(get("name")).toHaveValue("Avril");
  expect(get("name")).toHaveFocus();
});
it("UI11 · Échap ferme seulement la boîte active au-dessus du tiroir", async () => {
  function Parent() {
    const [detail, setDetail] = useState(false),
      [open, setOpen] = useState(true);
    const closeParent = useCallback(() => {
      setOpen(false);
    }, []);
    const closeChild = useCallback(() => {
      setDetail(false);
    }, []);
    return (
      <OvptDrawer testId="base" title="Liste" closeLabel="Retour" open={open} onClose={closeParent}>
        <button
          type="button"
          data-testid="show"
          onClick={() => {
            setDetail(true);
          }}
        >
          Détail
        </button>
        <OvptModal
          testId="child"
          title="Fiche"
          closeLabel="Fermer"
          open={detail}
          onClose={closeChild}
        >
          Fiche actuelle
        </OvptModal>
      </OvptDrawer>
    );
  }
  render(<Parent />);
  const user = userEvent.setup();
  await user.click(get("show"));
  expect(get("child-close")).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("child")).toBeNull();
  expect(screen.queryByTestId("base") !== null).toBe(true);
});
it("UI12 · La tabulation depuis la dernière saisie reste dans la boîte modale", async () => {
  render(<Side mode="modal" />);
  const user = userEvent.setup();
  await user.click(get("enter"));
  await user.tab();
  expect(get("name")).toHaveFocus();
  await user.tab();
  expect(get("layer").contains(document.activeElement)).toBe(true);
});
it("UI13 · Action sur ligne homonyme après permutation puis fermeture du message sans perte de cible", () => {
  const items = [
    { id: "a", name: "Même ligne" },
    { id: "b", name: "Même ligne" },
  ];
  function List({ reverse = false }: { reverse?: boolean }) {
    const [result, setResult] = useState("");
    return (
      <>
        <OvptTable
          testId="table"
          rows={reverse ? [...items].reverse() : items}
          getRowKey={(row) => row.id}
          columns={[
            { key: "name", header: "Titre", rowHeader: true, render: (row) => row.name },
            { key: "id", header: "Repère", align: "center", render: (row) => row.id },
          ]}
          ariaLabel="Lignes"
          rowAction={{
            header: "Geste",
            label: (r) => "Afficher " + r.id,
            onClick: (r) => {
              setResult(r.id);
            },
          }}
        />
        {result && (
          <OvptToast
            testId="result"
            tone="warning"
            title={"Ligne " + result}
            dismissLabel="Fermer"
            onDismiss={() => {
              setResult("");
            }}
          />
        )}
      </>
    );
  }
  const v = render(<List />);
  v.rerender(<List reverse />);
  click("table-row-b-action");
  expect(screen.getByRole("alert")).toHaveTextContent("Ligne b");
  click("result-dismiss");
  expect(screen.queryByRole("alert")).toBeNull();
  click("table-row-a-action");
  expect(get("result-title")).toHaveTextContent("Ligne a");
});
function Lookup({ kind }: { kind: "smart" | "filter" }) {
  const [current, commit] = useState("a");
  return (
    <>
      {kind === "smart" ? (
        <SmartField
          label="Équipe"
          options={opts}
          value={current}
          clearable
          testId="s"
          onValueChange={commit}
        />
      ) : (
        <FilterableSelect
          label="Équipe"
          options={opts}
          value={current}
          clearable
          testIdPrefix="s"
          onChange={commit}
        />
      )}
      <output data-testid="selection-result">{current}</output>
    </>
  );
}
for (const [code, kind, field] of [
  ["UI14", "smart", "s-input"],
  ["UI15", "filter", "s-search"],
] as const) {
  it(code + " · La recherche sélectionne puis efface la valeur validée de " + kind, async () => {
    const user = userEvent.setup();
    render(<Lookup kind={kind} />);
    await user.click(get("s-clear"));
    expect(get("selection-result").textContent).toBe("");
    expect(get(field)).toHaveFocus();
    await user.type(get(field), "classement");
    await user.click(await screen.findByRole("option", { name: /Comptabilité/ }));
    expect(get("selection-result")).toHaveTextContent("c");
    expect(get(field)).toHaveValue("Comptabilité");
    await user.click(get("s-toggle"));
    await user.keyboard("{Escape}");
    expect(get(field)).toHaveValue("Comptabilité");
  });
}
it("UI16 · L’état vide propose une action qui injecte la première valeur sélectionnable", async () => {
  function Empty() {
    const [list, set] = useState<typeof opts>([]);
    const [selected, commit] = useState("");
    return (
      <SmartField
        testId="draft"
        label="Équipe"
        options={list}
        value={selected}
        onValueChange={commit}
        emptyAction={{
          label: "Créer l’équipe",
          onPress: () => {
            set(opts);
          },
        }}
      />
    );
  }
  render(<Empty />);
  const user = userEvent.setup();
  await user.click(get("draft-empty-action"));
  expect(screen.queryByTestId("draft-empty-action")).toBeNull();
  await user.click(get("draft-toggle"));
  await user.click(await screen.findByRole("option", { name: /Équipe Atlas/ }));
  expect(get("draft-input")).toHaveValue("Équipe Atlas");
});
it("UI17 · Les exemples de compilation ne décrivent pas des actions persistantes de la console", () => {
  const contract = assertOvptUiRequiredTestIdContract();
  const [first, modal, drawer] = contract.valid;
  render(
    <>
      {first}
      {modal}
      {drawer}
    </>,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  click("contract-select-demo");
  click("contract-select-demo-option-alpha");
  expect(get("contract-select-demo")).toHaveTextContent("Alpha");
  const [missing] = contract.missingTestIdMustFailCompile;
  expect(missing?.props).not.toHaveProperty("testId");
});
