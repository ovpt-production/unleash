// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { LanguageSelector } from "../components/LanguageSelector";
import { VersionBadge } from "../components/VersionBadge";
import { ActionOverflowMenu } from "../components/ui/ActionOverflowMenu";
import { CopyIdButton } from "../components/ui/CopyIdButton";
import { TechnicalDetails } from "../components/ui/TechnicalDetails";
import {
  StructuredDataView,
  StructuredDetailModal,
  extractStructuredFields,
  computeSimpleLineDiff,
} from "../components/ui/StructuredDetailModal";
import { ToastProvider } from "../components/ui/ToastProvider";
import { CatalogDetails, CatalogMeta } from "../spaces/catalogPresentation";
const get = (name: string) => screen.getByTestId(name);
const hit = (s: string) => fireEvent.click(get(s));
const send = async (s: string) => {
  await act(async () => {
    hit(s);
    await Promise.resolve();
  });
};
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const restore = location.href;
function copy(writeText?: (s: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    value: writeText ? { writeText } : undefined,
    configurable: true,
  });
}
beforeEach(() => {
  history.replaceState(null, "", "/overview");
});
afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  history.replaceState(null, "", restore);
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const version = {
  product: "unleash",
  release: "27.1.1",
  version: "27.1.1",
  revision: "ABCD1234567FED",
};
const badge = "ovpt-version-badge",
  button = "ovpt-version-copy",
  popover = "ovpt-version-popover";
it("DT01 · Ouverture, copie, fermeture et restitution du focus sur la révision courte", async () => {
  const writes: string[] = [];
  copy((text) => {
    writes.push(text);
    return Promise.resolve();
  });
  render(<VersionBadge version={version} />);
  hit(badge);
  expect(get("ovpt-version-revision")).toHaveTextContent("sha-abcd1234567f");
  expect(get("ovpt-version-release")).toHaveTextContent(version.release);
  await send(button);
  expect(writes).toEqual(["OVPT · Unleash · 27.1.1 (sha-abcd1234567f)"]);
  expect(get(button)).toHaveTextContent("Copié");
  hit("ovpt-version-close");
  expect(screen.queryByTestId(popover)).toBeNull();
  expect(get(badge)).toHaveFocus();
  hit(badge);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(get(badge)).toHaveAttribute("aria-expanded", "false");
  hit(badge);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByTestId(popover)).toBeNull();
});
it("DT02 · La copie d’une révision inconnue conserve le produit et sa version sans suffixe inventé", async () => {
  const write = vi.fn<(s: string) => Promise<void>>().mockResolvedValue(undefined);
  copy(write);
  render(<VersionBadge version={{ ...version, revision: "" }} />);
  hit(badge);
  await send(button);
  expect(write).toHaveBeenCalledWith("OVPT · Unleash · 27.1.1");
});
for (const [code, kind] of [
  ["DT03", "missing"],
  ["DT04", "rejected"],
] as const) {
  it(code + " · Une copie de version " + kind + " retourne au libellé de départ", async () => {
    vi.useFakeTimers();
    copy(kind === "missing" ? undefined : () => Promise.reject(new Error("Indisponible")));
    render(<VersionBadge version={version} />);
    hit(badge);
    const initial = get(button).textContent;
    await send(button);
    expect(get(button)).toHaveTextContent("Copie indisponible");
    act(() => {
      vi.advanceTimersByTime(2501);
    });
    expect(get(button).textContent).toBe(initial);
  });
}
it("DT05 · Le résultat d’une copie terminée après chargement d’une autre version n’acquitte pas la nouvelle", async () => {
  let resolve!: () => void;
  const wait = new Promise<void>((r) => {
    resolve = r;
  });
  const values: string[] = [];
  copy((s) => {
    values.push(s);
    return wait;
  });
  const view = render(<VersionBadge version={version} />);
  hit(badge);
  hit(button);
  view.rerender(<VersionBadge version={{ ...version, release: "27.1.2" }} />);
  await act(async () => {
    resolve();
    await wait;
  });
  expect(values[0]).toContain("27.1.1");
  expect(get("ovpt-version-release")).toHaveTextContent("27.1.2");
  expect(get(button)).not.toHaveTextContent("Copié");
});
it("DT06 · Le badge indique le produit et la révision inconnue dans la langue active", () => {
  render(
    <I18nProvider initialLocale="en">
      <VersionBadge version={{ ...version, revision: "" }} />
    </I18nProvider>,
  );
  hit(badge);
  expect(get(popover).textContent).not.toMatch(/Produit|Non renseignée/);
});
it("DT07 · Le menu de langue met à jour le document, la préférence et la valeur cochée à la réouverture", async () => {
  const view = render(
    <I18nProvider initialLocale="fr">
      <LanguageSelector />
    </I18nProvider>,
  );
  const open = "language-selector-trigger";
  hit(open);
  hit("language-selector-option-en");
  expect(document.documentElement.lang).toMatch(/^en/);
  expect(get(open)).toHaveFocus();
  expect(get("language-selector")).toHaveAttribute("data-active-locale", "en");
  hit(open);
  expect(get("language-selector-option-en")).toHaveAttribute("aria-checked", "true");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(get(open)).toHaveFocus();
  hit(open);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByTestId("language-selector-menu")).toBeNull();
  view.unmount();
  render(
    <I18nProvider>
      <LanguageSelector />
    </I18nProvider>,
  );
  await waitFor(() => {
    expect(get("language-selector")).toHaveAttribute("data-active-locale", "en");
  });
  hit(open);
  hit("language-selector-option-fr");
  expect(document.documentElement.lang).toMatch(/^fr/);
});
function Broken({ fail }: { fail: boolean }) {
  if (fail) throw new Error("Document temporairement indisponible");
  return <p>Document relu</p>;
}
it("DT08 · Une nouvelle lecture après erreur restaure le panneau, sans simple disparition du message", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  function view(fail: boolean) {
    return (
      <SpaceErrorBoundary spaceLabel="Rapports">
        <Broken fail={fail} />
      </SpaceErrorBoundary>
    );
  }
  const v = render(view(true));
  const detail = get("space-error-boundary-disclosure-details");
  fireEvent.click(detail);
  expect(detail.closest("details")).toHaveTextContent("Document temporairement indisponible");
  v.rerender(view(false));
  expect(screen.queryByText("Document relu")).toBeNull();
  await send("space-error-boundary-btn-retry");
  expect(screen.getByText("Document relu")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  quiet.mockRestore();
});
it("DT09 · Revenir à l’accueil change de panneau après échec et conserve une seule navigation", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const home = vi.fn();
  function Shell() {
    const [failed, setFailed] = useState(true);
    return (
      <SpaceErrorBoundary
        onReturnHome={() => {
          home();
          setFailed(false);
        }}
      >
        {failed ? <Broken fail /> : <p>Tableau de bord retrouvé</p>}
      </SpaceErrorBoundary>
    );
  }
  render(<Shell />);
  await send("space-error-boundary-btn-return-home");
  expect(home).toHaveBeenCalledOnce();
  expect(screen.getByText("Tableau de bord retrouvé")).toBeInTheDocument();
});
it("DT10 · Une erreur de vue disparaît au changement de clé mais reste sur une simple mise à jour", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const view = (n: number, f: boolean) => (
    <SpaceErrorBoundary resetKey={n}>
      <Broken fail={f} />
    </SpaceErrorBoundary>
  );
  const h = render(view(1, true));
  h.rerender(view(1, false));
  expect(screen.queryByText("Document relu")).toBeNull();
  h.rerender(view(2, false));
  expect(screen.getByText("Document relu")).toBeInTheDocument();
});
it("DT11 · Le menu d’actions n’exécute qu’une action activée et choisie au clavier", async () => {
  const user = userEvent.setup();
  const first = vi.fn(),
    second = vi.fn();
  const items = [
    { id: "one", label: "Archiver", disabled: true, onAction: first },
    { id: "two", label: "Dupliquer", onAction: second, separatorBefore: true },
  ];
  render(<ActionOverflowMenu label="Options" testId="menu" items={items} />);
  await user.click(get("menu"));
  expect(screen.getByRole("menuitem", { name: "Archiver" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await user.keyboard("{End}{Enter}");
  expect(second).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
  expect(screen.queryByRole("menu")).toBeNull();
});
it("DT12 · Déplier les détails techniques et copier uniquement la référence réellement affichée", async () => {
  const write = vi.fn<(s: string) => Promise<void>>().mockResolvedValue(undefined);
  copy(write);
  render(
    <ToastProvider>
      <TechnicalDetails
        title="Détail du dossier"
        entries={[
          { label: "Nom", value: "Rapport" },
          { label: "Référence", value: "AV-2027", copyable: true },
          { label: "Nombre", value: 0 },
          { label: "Absent", value: null },
        ]}
      />
    </ToastProvider>,
  );
  const summary = get("technical-details-disclosure-item-l42");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent("AV-2027");
  expect(summary.closest("details")).toHaveTextContent("0");
  expect(summary.closest("details")).not.toHaveTextContent("Absent");
  await send("technical-details-copy-btn-copier-l-id");
  expect(write).toHaveBeenCalledWith("AV-2027");
});
it("DT13 · L’étiquette de copie ne reste pas acquittée sur le document choisi ensuite", async () => {
  const write = vi.fn<(s: string) => Promise<void>>().mockResolvedValue(undefined);
  copy(write);
  const view = (name: string) => (
    <ToastProvider>
      <CopyIdButton testId="copy" value={name} label="Copier" />
    </ToastProvider>
  );
  const v = render(view("Mai"));
  await send("copy");
  expect(write).toHaveBeenCalledWith("Mai");
  expect(get("copy")).toHaveTextContent("Copié");
  v.rerender(view("Juin"));
  expect(get("copy")).not.toHaveTextContent("Copié");
});
const fields = [
  { label: "Projet", value: "Papeterie" },
  { label: "Livré", value: false },
  { label: "Quantité", value: 0 },
  { label: "Valeur absente", value: null },
];
const raw = { name: "Papeterie", qty: 0, rooms: ["Nord", "Sud"] };
function Sheet() {
  const [open, setOpen] = useState(true);
  return (
    <ToastProvider>
      <button
        type="button"
        data-testid="again"
        onClick={() => {
          setOpen(true);
        }}
      >
        Rouvrir
      </button>
      <StructuredDetailModal
        isOpen={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Révision"
        fields={fields}
        rawData={raw}
        timeline={[{ id: "archive", title: "Archivé", detail: "lot 44", tone: "attention" }]}
        diff={{ before: "a\nb", after: "a\nc" }}
      />
    </ToastProvider>
  );
}
it("DT14 · Résumé et source technique ont des contenus distincts puis le bouton ferme le détail", async () => {
  const write = vi.fn<(s: string) => Promise<void>>().mockResolvedValue(undefined);
  copy(write);
  render(<Sheet />);
  await send("structured-detail-copy");
  expect(write).toHaveBeenNthCalledWith(1, "Projet: Papeterie\nLivré: Non\nQuantité: 0");
  hit("structured-detail-raw-toggle");
  expect(get("structured-detail-raw")).toHaveTextContent("Nord");
  await send("structured-detail-copy-raw");
  expect(JSON.parse(write.mock.calls[1]?.[0] ?? "null")).toEqual(raw);
  hit("structured-detail-raw-toggle");
  expect(screen.queryByTestId("structured-detail-raw")).toBeNull();
  hit("structured-detail-close");
  await waitFor(() => {
    expect(screen.queryByTestId("structured-detail-modal")).toBeNull();
  });
  hit("again");
  expect(screen.queryByTestId("structured-detail-raw")).toBeNull();
});
it("DT15 · La fermeture au clavier du détail s’effectue depuis la boîte qui a reçu le focus", async () => {
  const user = userEvent.setup();
  render(<Sheet />);
  const box = get("structured-detail-modal");
  await waitFor(() => {
    expect(box.contains(document.activeElement)).toBe(true);
  });
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("structured-detail-modal")).toBeNull();
  });
  expect(get("again")).toBeEnabled();
});
it("DT16 · Une nouvelle fiche ne reprend pas l’état de copie du résumé précédent", async () => {
  const write = vi.fn<(s: string) => Promise<void>>().mockResolvedValue(undefined);
  copy(write);
  const view = (value: string) => (
    <ToastProvider>
      <StructuredDataView copyTestId="copy" fields={[{ label: "Projet", value }]} />
    </ToastProvider>
  );
  const v = render(view("Atlas"));
  await send("copy");
  expect(write).toHaveBeenCalledWith("Projet: Atlas");
  v.rerender(view("Comptabilité"));
  expect(screen.getByText("Comptabilité")).toBeInTheDocument();
  expect(get("copy").textContent).not.toMatch(/copié/i);
});
it("DT17 · Le résumé n’abîme pas les caractères à deux unités UTF-16 au seuil de troncature", () => {
  const value = "a".repeat(136) + "😀" + " suite";
  const display = String(extractStructuredFields({ description: value })[0]?.value);
  expect(display.endsWith("…")).toBe(true);
  expect(decodeURIComponent(encodeURIComponent(display))).toBe(display);
});
it("DT18 · Un résumé imbriqué conserve le zéro, les booléens et la borne de champs", () => {
  const items = extractStructuredFields(
    {
      name: "Fin juin",
      status: "ouvert",
      rows: [{ prix: 0 }, { prix: 5 }],
      active: true,
      empty: null,
    },
    4,
  );
  expect(items).toHaveLength(4);
  expect(items.some((f) => String(f.value) === "0")).toBe(true);
  expect(items.some((f) => String(f.value) === "5")).toBe(true);
  expect(extractStructuredFields(null)).toEqual([]);
});
it("DT19 · Une différence avec lignes répétées reconstruit avant et après sans perdre une ligne vide", () => {
  for (const [a, b] of [
    ["x\nx\ny", "y\nx\nx"],
    ["", "v\n"],
    ["a\nb\nc", "a\nd\nc"],
    ["v\n", ""],
  ] as const) {
    const delta = computeSimpleLineDiff(a, b);
    expect(
      delta
        .filter((r) => r.kind !== "add")
        .map((r) => r.line)
        .join("\n"),
    ).toBe(a);
    expect(
      delta
        .filter((r) => r.kind !== "remove")
        .map((r) => r.line)
        .join("\n"),
    ).toBe(b);
  }
});
it("DT20 · Une fiche catalogue repliée conserve sa valeur quand le détail est rouvert", () => {
  render(
    <CatalogDetails title="Sources" action>
      <CatalogMeta
        rows={[
          ["Nom", "Atelier"],
          ["Total", 0],
          ["Complément", "Une ligne beaucoup plus longue"],
          ["Vide", null],
        ]}
      />
    </CatalogDetails>,
  );
  const trigger = get("catalog-presentation-disclosure-item-l43");
  fireEvent.click(trigger);
  expect(trigger.closest("details")).toHaveAttribute("open");
  expect(screen.getByText("0").closest("div")).toHaveAttribute("data-compact", "true");
  fireEvent.click(trigger);
  expect(trigger.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(trigger);
  expect(screen.getByText("Atelier")).toBeInTheDocument();
});
