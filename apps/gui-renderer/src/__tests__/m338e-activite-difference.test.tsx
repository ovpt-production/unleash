// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
// jsdom ne mesure pas les plages de texte. CodeMirror attend une liste
// de rectangles même quand il n’y a aucune cellule de mise en page.
const rangeDescriptors: Record<
  "getClientRects" | "getBoundingClientRect",
  PropertyDescriptor | undefined
> = {
  getClientRects: Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects"),
  getBoundingClientRect: Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect"),
};
beforeEach(() => {
  if (typeof Range.prototype.getClientRects !== "function") {
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => Object.assign([], { item: () => null }),
    });
  }
  if (typeof Range.prototype.getBoundingClientRect !== "function") {
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
  }
});
afterEach(() => {
  for (const name of ["getClientRects", "getBoundingClientRect"] as const) {
    const original = rangeDescriptors[name];
    if (original) Object.defineProperty(Range.prototype, name, original);
    else Reflect.deleteProperty(Range.prototype, name);
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import type { MarkdownDocumentAst } from "../ipc/types";
function show(originalText: string, modifiedText: string) {
  render(
    <DiffAndReportPanel
      mode="diff"
      reportAst={null}
      diff={{
        title: "Fiche",
        path: "fiche.txt",
        originalText,
        modifiedText,
        baseRevision: "1",
        targetRevision: "2",
        totalLines: originalText.split("\n").length,
      }}
    />,
  );
}
const nav = (suffix: string) => click("diff-and-report-btn-" + suffix);
const label = () => el("diff-change-counter");
it("DF01 [34,35,36,37,38] Basculer la disposition, le retour à la ligne et naviguer entre deux écarts", async () => {
  show("A\nB\nC\nD\nE\nF\nG", "Z\nB\nC\nD\nE\nF\nX");
  await nav("sans-retour-a-la-ligne");
  expect(el("diff-and-report-btn-sans-retour-a-la-ligne")).toHaveAttribute("aria-pressed", "true");
  await nav("premier-changement");
  expect(label()).toHaveTextContent("1 / 2");
  await nav("changement-precedent");
  expect(label()).toHaveTextContent("2 / 2");
  await nav("changement-suivant");
  expect(label()).toHaveTextContent("1 / 2");
  await click("diff-layout-toggle");
  expect(el("diff-unified-view")).toHaveTextContent("Z");
  expect(has("codemirror-diff-host")).toBeNull();
  await click("diff-layout-toggle");
  expect(el("codemirror-diff-host").querySelectorAll(".cm-editor")).toHaveLength(2);
});
it("DF02 [33,39] Déployer la lecture, cliquer le lien et réduire le même document", async () => {
  const reportAst = {
    truncated: false,
    total_nodes: 2,
    blocked_raw_html_count: 0,
    blocked_url_count: 0,
    blocks: [
      {
        kind: "paragraph",
        children: [
          {
            kind: "link",
            href: "https://rapport.example.test/part/02?q=2",
            title: "Résultat",
            children: [{ kind: "text", text: "Voir le détail" }],
          },
        ],
      },
    ],
  } as MarkdownDocumentAst;
  render(<DiffAndReportPanel mode="report" reportAst={reportAst} diff={null} />);
  await click("report-expand-toggle");
  expect(el("markdown-ast-report")).toHaveClass("markdown-ast-view-expanded");
  let opened = "";
  const link = el("diff-and-report-link-item-l190") as HTMLAnchorElement;
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    opened = link.href;
  });
  fireEvent.click(link);
  expect(opened).toBe("https://rapport.example.test/part/02?q=2");
  expect(link.target).toBe("_blank");
  await click("report-expand-toggle");
  expect(el("markdown-ast-report")).not.toHaveClass("markdown-ast-view-expanded");
});
it("DF03 [] Le deuxième changement proche doit être identifié et mis en évidence sur la bonne ligne", async () => {
  vi.stubGlobal("innerWidth", 390);
  show("ancien\nstable\navant", "nouveau\nstable\naprès");
  await nav("premier-changement");
  await nav("changement-suivant");
  expect(label()).toHaveTextContent("2 / 2");
  const active = el("diff-unified-view").querySelectorAll(".diff-unified-line-active");
  expect([...active].map((e) => e.textContent).join(" ")).toContain("après");
});
it("DF04 [] Le dernier changement au-delà de quarante blocs doit pouvoir être atteint via le compteur", async () => {
  vi.stubGlobal("innerWidth", 390);
  const text = (tag: string) =>
    Array.from({ length: 41 }, (_, i) =>
      [tag + String(i), "a", "b", "c", "d", "e"].join("\n"),
    ).join("\n");
  show(text("avant"), text("après"));
  await nav("premier-changement");
  await nav("changement-precedent");
  expect(label()).toHaveTextContent("41 / 41");
  expect(
    el("diff-unified-view").querySelector('.diff-unified-line-active[data-hunk-index="40"]'),
  ).toBeTruthy();
});
it("DF05 [] Une ligne blanche finale ajoutée ne doit pas compter comme identique", () => {
  show("Ventes", "Ventes\n");
  expect(label()).toHaveTextContent("1 changement");
});

import { cleanup } from "@testing-library/react";
it("DF06 [] Les vues 1440, 1280 et 390 basculent selon les dimensions simulées et gardent les changements lisibles", () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  vi.stubGlobal("innerWidth", 1440);
  show("Ancien", "Nouveau");
  expect(el("codemirror-diff-host").querySelectorAll(".cm-editor")).toHaveLength(2);
  for (const width of [1280, 390, 1440]) {
    vi.stubGlobal("innerWidth", width);
    fireEvent(window, new Event("resize"));
    if (width === 390) {
      expect(el("diff-unified-view")).toHaveTextContent("Nouveau");
      expect(has("codemirror-diff-host")).toBeNull();
    } else expect(el("codemirror-diff-host").querySelectorAll(".cm-editor")).toHaveLength(2);
  }
});
it("DF07 [] Insertion, suppression et comparaison identique restent explicites dans la vue compacte", async () => {
  vi.stubGlobal("innerWidth", 390);
  for (const [a, b] of [
    ["A", "A\nAjout"],
    ["A\nAjout", "A"],
  ] as const) {
    show(a, b);
    await nav("changement-suivant");
    expect(label()).toHaveTextContent("1 / 1");
    expect(el("diff-unified-view")).toHaveTextContent("Ajout");
    cleanup();
  }
  show("Identique", "Identique");
  expect(el("diff-unified-view")).toHaveTextContent("Identique");
  expect(el("diff-and-report-btn-changement-suivant")).toBeDisabled();
});
it("DF08 [] Le rapport structuré conserve le tableau, les listes, le code et son indicateur de lecture incomplet", () => {
  const cell = (text: string) => [{ kind: "text" as const, text }];
  const ast = {
    truncated: true,
    total_nodes: 13,
    blocked_raw_html_count: 0,
    blocked_url_count: 0,
    blocks: [
      {
        kind: "paragraph",
        children: [
          { kind: "emphasis", children: cell("Détail") },
          { kind: "soft_break" },
          { kind: "strikethrough", children: cell("Obsolète") },
          { kind: "hard_break" },
        ],
      },
      {
        kind: "list",
        ordered: true,
        start: 3,
        items: [[{ kind: "paragraph", children: cell("Phase trois") }]],
      },
      { kind: "code_block", language: "text", code: "Données brutes" },
      { kind: "thematic_break" },
      {
        kind: "table",
        headers: [cell("Nom"), cell("État")],
        rows: [[cell("Ligne"), cell("Fait")]],
      },
    ],
  } as MarkdownDocumentAst;
  render(<DiffAndReportPanel mode="report" reportAst={ast} diff={null} />);
  const doc = el("markdown-ast-report");
  expect(doc.querySelector("em")).toHaveTextContent("Détail");
  expect(doc.querySelector("del")).toHaveTextContent("Obsolète");
  expect(doc.querySelector("ol")).toHaveAttribute("start", "3");
  expect(doc.querySelector("pre code")).toHaveTextContent("Données brutes");
  expect(doc.querySelector("hr")).toBeVisible();
  expect(screen.getByRole("cell", { name: "Fait" })).toBeVisible();
  expect(el("diff-and-report-badge-contenu-tronque-au-plafond")).toBeVisible();
  Object.defineProperties(doc, { clientHeight: { value: 300 }, scrollHeight: { value: 800 } });
  fireEvent.scroll(doc);
  expect(el("report-scroll-more-hint")).toBeVisible();
  doc.scrollTop = 500;
  fireEvent.scroll(doc);
  expect(has("report-scroll-more-hint")).toBeNull();
});
it("DF09 [] La panne du diff et celle du rapport gardent deux messages indépendants", () => {
  render(
    <DiffAndReportPanel
      reportAst={null}
      diff={null}
      diffErrorLabel="Comparaison interrompue"
      reportErrorLabel="Rapport en attente"
    />,
  );
  expect(el("diff-error-state")).toHaveTextContent("Comparaison interrompue");
  expect(screen.getByText("Rapport en attente")).toBeVisible();
  expect(has("markdown-ast-report")).toBeNull();
});
