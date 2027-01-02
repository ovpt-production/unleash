// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { MarkdownDocumentAst } from "../ipc/types";
import { ChatMarkdown } from "../spaces/chat/ChatMarkdown";
import { ChatHistory } from "../spaces/chat/ChatHistory";
import { ChatMessageView, formatParticipantDetail } from "../spaces/chat/ChatMessageView";
import { chatMessage } from "../spaces/chat/chatViews";
import { ModelCombobox } from "../components/ui/ModelCombobox";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";
const el = (s: string) => screen.getByTestId(s);
const txt = (text: string) => ({ kind: "text" as const, text });
const p = (text: string) => ({ kind: "paragraph" as const, children: [txt(text)] });
const tree = (blocks: MarkdownDocumentAst["blocks"], truncated = false): MarkdownDocumentAst => ({
  blocks,
  truncated,
  total_nodes: blocks.length,
  blocked_raw_html_count: 0,
  blocked_url_count: 0,
});
const inline: MarkdownDocumentAst["blocks"][number] = {
  kind: "paragraph",
  children: [
    { kind: "strong", children: [txt("Résultat")] },
    { kind: "soft_break" },
    { kind: "emphasis", children: [txt("révisé")] },
    { kind: "hard_break" },
    { kind: "strikethrough", children: [txt("ancienne version")] },
    { kind: "code", text: "f(x)" },
    {
      kind: "link",
      title: null,
      href: "https://rapport.example.invalid/atlas",
      children: [txt("Source Atlas")],
    },
  ],
};
const doc = tree(
  [
    ...[1, 2, 3, 4, 5, 6].map((level) => ({
      kind: "heading" as const,
      level,
      children: [txt("Titre " + String(level))],
    })),
    inline,
    { kind: "blockquote", children: [p("Extrait")] },
    { kind: "thematic_break" },
    { kind: "list", ordered: true, start: 7, items: [[p("Premier")], [p("Second")]] },
    { kind: "list", ordered: false, start: 1, items: [[p("Résumé")]] },
    { kind: "code_block", language: null, code: "a + b\nc + d" },
    {
      kind: "table",
      headers: [[txt("Année")], [txt("Montant")]],
      rows: [
        [[txt("2027")], [txt("1 950,20 €")]],
        [[txt("2028")], [txt("à confirmer")]],
      ],
    },
  ],
  true,
);
afterEach(() => {
  setActiveLocale("fr", { persist: false });
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("V01 · Les documents structurés conservent le balisage sémantique, la hiérarchie, les montants et la pagination de la liste", async () => {
  const bus = new FixtureTransport({ markdown: doc }),
    v = render(<ChatMarkdown transport={bus} body="Extrait structuré" />);
  await screen.findByText("Titre 1");
  for (let level = 1; level <= 6; level++)
    expect(
      screen.getByRole("heading", { level: level + 2, name: "Titre " + String(level) }),
    ).toBeVisible();
  expect(v.container.querySelector("strong")).toHaveTextContent("Résultat");
  expect(v.container.querySelector("em")).toHaveTextContent("révisé");
  expect(v.container.querySelector("del")).toHaveTextContent("ancienne version");
  expect(v.container.querySelector("br")).toBeInTheDocument();
  expect(v.container.querySelector("code")).toHaveTextContent("f(x)");
  expect(v.container.querySelector("blockquote")).toHaveTextContent("Extrait");
  expect(screen.getByRole("separator")).toBeVisible();
  expect(v.container.querySelector("ol")).toHaveAttribute("start", "7");
  expect(v.container.querySelector("ul")).toHaveTextContent("Résumé");
  expect(screen.getAllByRole("columnheader").map((c) => c.textContent)).toEqual([
    "Année",
    "Montant",
  ]);
  expect(screen.getAllByRole("cell").map((c) => c.textContent)).toEqual([
    "2027",
    "1 950,20 €",
    "2028",
    "à confirmer",
  ]);
  const region = screen.getByRole("region");
  region.focus();
  expect(region).toHaveFocus();
  expect(v.container.querySelector("pre code")?.textContent).toBe("a + b\nc + d");
  expect(el("chat-markdown-alert-mise-en-forme-limitee-a-la-t")).toBeVisible();
  const link = screen.getByRole("link");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAccessibleName("Source Atlas");
});
it("V02 · Remplacer un message en cours de composition écarte le rendu tardif de l’ancien texte", async () => {
  let finish!: (d: MarkdownDocumentAst) => void;
  const bus = new FixtureTransport({
    markdown: (text) =>
      text === "Alpha"
        ? new Promise<MarkdownDocumentAst>((r) => {
            finish = r;
          })
        : tree([p(text)]),
  });
  const v = render(<ChatMarkdown transport={bus} body="Alpha" />);
  v.rerender(<ChatMarkdown transport={bus} body="Beta" />);
  expect(await screen.findByText("Beta")).toBeVisible();
  await act(async () => {
    finish(tree([p("Alpha")]));
    await Promise.resolve();
  });
  expect(screen.queryByText("Alpha")).toBeNull();
  expect(screen.getByText("Beta")).toBeVisible();
});
it("V03 · Le texte initial garde une mise en forme lisible face à une projection absente et à une panne", async () => {
  const bus = new FixtureTransport({
    markdown: (text) => {
      if (text === "Panne") throw new Error("Hors ligne");
      return null as unknown as MarkdownDocumentAst;
    },
  });
  const v = render(<ChatMarkdown transport={bus} body="Question sur le bilan" />);
  expect(await screen.findByText("Question sur le bilan")).toBeVisible();
  v.rerender(<ChatMarkdown transport={bus} body="Panne" />);
  expect(await screen.findByText("Panne")).toBeVisible();
  expect(v.container.querySelector(".chat-markdown-fallback")).toBeVisible();
});
it("V04 · Un rejet de conversion après démontage n’ajoute aucun message de remplacement", async () => {
  let reject!: (e: Error) => void;
  const bus = new FixtureTransport({
    markdown: () =>
      new Promise<MarkdownDocumentAst>((_, r) => {
        reject = r;
      }),
  });
  const v = render(<ChatMarkdown transport={bus} body="Annulé" />);
  v.unmount();
  await act(async () => {
    reject(new Error("Fin de tâche"));
    await Promise.resolve();
  });
  expect(screen.queryByText("Annulé")).toBeNull();
});
it("V05 · Les infobulles de lien sans titre suivent la langue choisie", async () => {
  setActiveLocale("en", { persist: false });
  render(<ChatMarkdown transport={new FixtureTransport({ markdown: doc })} body="Link" />);
  const link = await screen.findByRole("link");
  expect(link.getAttribute("title")).not.toContain("Ouvre dans un nouvel onglet");
});
it("V06 · Une identité incomplète garde son libellé et l’attente de traitement reste annoncée", () => {
  const item = chatMessage({
    message_id: "q",
    author: "uid:",
    body: "Question",
    created_at_ms: 1798761600000,
    needs_processing: true,
    attachments: [],
  });
  render(<ChatMessageView transport={new FixtureTransport({})} item={item} mine={false} />);
  expect(formatParticipantDetail("uid:   ")).toBe("uid:");
  expect(screen.getByText("En attente de traitement")).toBeVisible();
});
function history(term = "", offline = false) {
  const page = {
    request_id: "local",
    result: {
      items: [
        {
          conversation_id: "c",
          project_id: "autre",
          state: "open",
          title: "Autre projet",
          created_at_ms: 1798761600000,
          updated_at_ms: 1798761600000,
          revision: 1,
        },
      ],
      next_cursor: "suite",
    },
  };
  const b = new FixtureTransport({
    queries: { ListConversations: page, SearchConversations: page },
  });
  function View() {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...env, runtimeMode: "web" }}>
        <ChatHistory
          id="personnel"
          transport={b}
          projectId={null}
          enabled={!offline}
          disabledReason={offline ? "offline" : null}
          activeId={null}
          selectionLocked={false}
          refresh={0}
          searchState={{ input: term, page: null }}
          onSelect={vi.fn()}
          onNew={vi.fn()}
        />
      </RuntimeContext.Provider>
    );
  }
  return { mounted: render(<View />), b };
}
it("V07 · L’historique personnel distingue page sans résultat de recherche et page sans conversation personnelle", async () => {
  const a = history();
  expect(await screen.findByText(/Aucune conversation personnelle sur cette page/)).toBeVisible();
  expect(screen.queryByText("Autre projet")).toBeNull();
  a.mounted.unmount();
  history("Atlas");
  expect(await screen.findByText(/Aucun fil correspondant sur cette page/)).toBeVisible();
});
it("V08 · En mode web interrompu le panneau nomme le service de l’espace et ne lance pas de lecture", () => {
  const a = history("", true);
  expect(screen.getByText(/service de l’espace est connecté/)).toBeVisible();
  expect(a.b.queries("ListConversations")).toHaveLength(0);
});
it("V09 · Un modèle cloud estimé reste identifiable après fusion des doublons et recherche dans ses capacités", async () => {
  const choose = vi.fn();
  render(
    <ModelCombobox
      value=""
      onChange={choose}
      allowCustomId={false}
      options={[
        {
          id: "atlas",
          tier: "cloud",
          capabilities: ["reasoning", "tools"],
          capabilitiesSource: "estimated",
        },
        { id: "atlas", label: "Doublon", tier: "local" },
      ]}
    />,
  );
  const box = el("model-combobox-search");
  await userEvent.click(box);
  await userEvent.type(box, "atlas");
  const row = el("model-combobox-option-atlas");
  expect(row).not.toHaveTextContent("Doublon");
  expect(row.querySelector('[data-source="estimated"]')).toBeInTheDocument();
  expect(screen.queryByTestId("model-combobox-custom-toggle")).toBeNull();
  await userEvent.click(row);
  expect(choose).toHaveBeenCalledWith("atlas");
});
it("V10 · Le chargement vide de la liste de modèles est traduit en anglais", async () => {
  setActiveLocale("en", { persist: false });
  render(<ModelCombobox value="" onChange={vi.fn()} options={[]} loading allowCustomId={false} />);
  await userEvent.click(el("model-combobox-search"));
  const state = await screen.findByTestId("model-combobox-view-item-l251");
  expect(state.textContent).not.toContain("Détection des modèles en cours");
});
function Stack() {
  const { notify } = useToast();
  return (
    <button
      onClick={() => {
        notify({ title: "Essai", durationMs: 0 });
      }}
    >
      Ajouter
    </button>
  );
}
it("V11 · Fermer une notification au clavier sans focus précédent déplace le focus sur la suivante", async () => {
  render(
    <ToastProvider>
      <Stack />
    </ToastProvider>,
  );
  for (let n = 0; n < 2; n++) fireEvent.click(screen.getByText("Ajouter"));
  const current = el("toast-close-1");
  act(() => {
    current.focus();
  });
  fireEvent.mouseEnter(el("toast-item-1"));
  fireEvent.mouseLeave(el("toast-item-1"));
  await act(async () => {
    fireEvent.click(current);
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(el("toast-close-2")).toHaveFocus();
  });
  expect(screen.queryByTestId("toast-item-1")).toBeNull();
});
it("V12 · Le délai reprend lorsque les deux causes de suspension disparaissent dans l’ordre inverse", () => {
  vi.useFakeTimers();
  function Delayed() {
    const { notify } = useToast();
    return (
      <button
        onClick={() => {
          notify({ title: "Lecture", durationMs: 1000 });
        }}
      >
        Lire
      </button>
    );
  }
  render(
    <ToastProvider>
      <Delayed />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByText("Lire"));
  const card = el("toast-item-1");
  act(() => {
    el("toast-close-1").focus();
  });
  fireEvent.mouseEnter(card);
  act(() => {
    el("toast-close-1").blur();
  });
  act(() => {
    vi.advanceTimersByTime(1800);
  });
  expect(card).toBeVisible();
  fireEvent.mouseLeave(card);
  act(() => {
    vi.advanceTimersByTime(1001);
  });
  expect(card).not.toBeInTheDocument();
});
