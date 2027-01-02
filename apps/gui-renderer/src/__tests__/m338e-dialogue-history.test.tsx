// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ChatSpace } from "../spaces/ChatSpace";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { ChatHistory, type ChatHistorySearchState } from "../spaces/chat/ChatHistory";
import { conversationLabel, conversationPage } from "../spaces/chat/chatViews";
import { setActiveLocale } from "../i18n";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const project = "23000000-0000-4000-8000-000000000001";
const next = "88000000-0000-4000-8000-000000000002";
const row = (text: string, scope: string | null = project) => ({
  conversation_id: "c-" + text,
  project_id: scope,
  title: text,
  revision: 1,
  created_at_ms: 1798761600000,
  updated_at_ms: 1798761610000,
  state: "open",
  last_message_preview: "Dernier message " + text,
});
const q = (items: ReturnType<typeof row>[], next_cursor: string | null = null) => ({
  request_id: "local",
  result: { items, next_cursor },
});
const el = (s: string) => screen.getByTestId("chat-history-" + s);
const hit = async (s: string) => {
  await act(async () => {
    fireEvent.click(el("btn-" + s));
    await Promise.resolve();
  });
};
function setup(bus: FixtureTransport, initial?: ChatHistorySearchState) {
  const onNew = vi.fn(),
    onClose = vi.fn(),
    onSelect = vi.fn(),
    onSelectProject = vi.fn();
  const view = (props = {}) => (
    <ChatHistory
      id="recent"
      projectId={project}
      activeId="c-Alfa"
      transport={bus}
      enabled
      selectionLocked={false}
      refresh={0}
      {...(initial ? { searchState: initial } : {})}
      onNew={onNew}
      onClose={onClose}
      onSelect={onSelect}
      onSelectProject={onSelectProject}
      {...props}
    />
  );
  const root = render(view());
  return {
    onNew,
    onClose,
    onSelect,
    onSelectProject,
    change: (props: {
      projectId?: string | null;
      enabled?: boolean;
      selectionLocked?: boolean;
      canCreate?: boolean;
    }) => {
      root.rerender(view(props));
    },
  };
}
afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/chat");
  setActiveLocale("fr", { persist: false });
  vi.useRealTimers();
});
it("H01 [238,239,243] · Création et fermeture appellent la bonne commande, la sélection verrouillée ne passe pas", async () => {
  const b = new FixtureTransport({ queries: { ListConversations: q([row("Alfa")]) } });
  const hooks = setup(b);
  await screen.findByText("Alfa");
  await hit("nouvelle-question");
  expect(hooks.onNew).toHaveBeenCalledOnce();
  await hit("fermer-l-historique");
  expect(hooks.onClose).toHaveBeenCalledOnce();
  hooks.change({ selectionLocked: true });
  await hit("history-project-badge");
  await hit("nouvelle-question");
  expect(hooks.onNew).toHaveBeenCalledOnce();
  expect(hooks.onSelect).not.toHaveBeenCalled();
  hooks.change({ canCreate: false });
  expect(el("btn-nouvelle-question")).toBeDisabled();
  await hit("history-project-badge");
  expect(hooks.onSelect).toHaveBeenCalledWith("c-Alfa");
  expect(hooks.onSelectProject).not.toHaveBeenCalled();
});
it("H02 [244,245,246] · Aller-retour de trois pages, curseurs opaques et retour à la première page", async () => {
  const b = new FixtureTransport({
    queries: {
      ListConversations: ({ payload }) =>
        payload.opaque_cursor === "x2"
          ? q([row("Gamma")])
          : payload.opaque_cursor === "x1"
            ? q([row("Beta")], "x2")
            : q([row("Alfa")], "x1"),
    },
  });
  setup(b);
  await screen.findByText("Alfa");
  for (const [suffix, expected] of [
    ["conversations-suivantes", "Beta"],
    ["conversations-suivantes", "Gamma"],
    ["page-precedente", "Beta"],
    ["page-precedente", "Alfa"],
    ["conversations-suivantes", "Beta"],
    ["conversations-suivantes", "Gamma"],
    ["debut", "Alfa"],
  ] as const) {
    await hit(suffix);
    expect(screen.getByText(expected)).toBeVisible();
    expect(el("btn-history-project-badge")).toHaveTextContent("Dernier message " + expected);
  }
  expect(b.queries("ListConversations").map((v) => v.request.payload.opaque_cursor)).toEqual([
    undefined,
    "x1",
    "x2",
    "x1",
    undefined,
    "x1",
    "x2",
    undefined,
  ]);
  expect(screen.queryByTestId("chat-history-btn-page-precedente")).toBeNull();
});
it("H03 [240,241,243] · Recherche temporisée et choix explicite de la conversation d’un autre projet", async () => {
  const b = new FixtureTransport({
    queries: {
      ListConversations: q([row("Alfa")], "x1"),
      SearchConversations: (r) => q([row("Budget", r.payload.all_projects ? next : project)], "x4"),
    },
  });
  const hooks = setup(b);
  await screen.findByText("Alfa");
  vi.useFakeTimers();
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "  Bud  " } });
  fireEvent.change(input, { target: { value: "  Budget  " } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(179);
  });
  expect(b.queries("SearchConversations")).toHaveLength(0);
  expect(el("alert-actualisation-de-la-liste")).toBeVisible();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(b.queries("SearchConversations")[0]?.request).toEqual({
    project_id: project,
    payload: { page_size: 24, query: "Budget" },
  });
  expect(screen.getByText("Budget")).toBeVisible();
  expect(input).toHaveValue("  Budget  ");
  await hit("conversations-suivantes");
  await act(async () => {
    fireEvent.click(el("all-projects-toggle"));
    await Promise.resolve();
  });
  expect(b.queries("SearchConversations").at(-1)?.request).toEqual({
    project_id: null,
    payload: { page_size: 24, query: "Budget", all_projects: true },
  });
  expect(el("project-badge")).toHaveTextContent(next.slice(0, 8));
  await hit("history-project-badge");
  expect(hooks.onSelectProject).toHaveBeenCalledWith(next);
  expect(hooks.onSelect).toHaveBeenCalledWith("c-Budget");
  expect(hooks.onSelect.mock.invocationCallOrder[0]).toBeGreaterThan(
    must(hooks.onSelectProject.mock.invocationCallOrder[0]),
  );
});
it("H04 [242] · Une erreur de liste se reprend sans changer de projet ni de curseur", async () => {
  let offline = true;
  const b = new FixtureTransport({
    queries: {
      ListConversations: () => {
        if (offline) throw new Error("Indisponible");
        return q([row("Reprise")]);
      },
    },
  });
  setup(b, { input: "", page: { cursor: "après", term: "", stack: [null] } });
  const retry = await screen.findByTestId("chat-history-query-item-l209-retry");
  offline = false;
  fireEvent.click(retry);
  await screen.findByText("Reprise");
  expect(b.queries("ListConversations").map((x) => x.request)).toEqual(
    Array(2).fill({ project_id: project, payload: { opaque_cursor: "après", page_size: 24 } }),
  );
});
it("H05 · Un curseur répété doit encore permettre de revenir à la première page", async () => {
  const b = new FixtureTransport({
    queries: {
      ListConversations: (r) => q([row(r.payload.opaque_cursor ? "Beta" : "Alfa")], "x1"),
    },
  });
  setup(b);
  await screen.findByText("Alfa");
  await hit("conversations-suivantes");
  expect(screen.getByText("Beta")).toBeVisible();
  const stale = screen.queryByTestId("chat-history-btn-conversations-suivantes");
  if (stale) await hit("conversations-suivantes");
  await hit("page-precedente");
  expect(b.queries("ListConversations").map((v) => v.request.payload.opaque_cursor)).toEqual([
    undefined,
    "x1",
    undefined,
  ]);
});
const toggle = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId("chat-btn-historique"));
    await Promise.resolve();
  });
};
const open = async () => {
  if (screen.getByTestId("chat-btn-historique").getAttribute("aria-expanded") !== "true")
    await toggle();
};
it("H06 [91] · Réouverture de l’historique global sans transfert du curseur global au projet courant", async () => {
  const b = new FixtureTransport({
    queries: {
      ListConversations: (r) => q([row("Alfa")], r.payload.all_projects ? "global-2" : null),
    },
  });
  window.history.replaceState(null, "", "/chat");
  render(<ChatSpace transport={b} projectId={project} onConfigureModel={vi.fn()} />);
  await open();
  await screen.findByText("Alfa");
  await act(async () => {
    fireEvent.click(el("all-projects-toggle"));
    await Promise.resolve();
  });
  await hit("conversations-suivantes");
  expect(b.queries("ListConversations").at(-1)?.request.payload.opaque_cursor).toBe("global-2");
  await toggle();
  expect(screen.queryByTestId("chat-history-all-projects-toggle")).toBeNull();
  await toggle();
  await screen.findByText("Alfa");
  const last = must(b.queries("ListConversations").at(-1)).request;
  expect(last.payload.opaque_cursor !== "global-2" || last.payload.all_projects === true).toBe(
    true,
  );
});
it("H07 · Une conversation sans titre doit avoir son nom de repli anglais", () => {
  setActiveLocale("en", { persist: false });
  const data = conversationPage({ items: [{ ...row("doc"), title: null }], next_cursor: null });
  expect(conversationLabel(must(data.rows[0]))).not.toMatch(/^Conversation du /);
});
it("H08 [96] · Le choix explicite de la conversation de Beta charge cette conversation sous Beta", async () => {
  const cid = "10000000-0000-4000-8000-000000000033";
  const b = new FixtureTransport({
    queries: {
      ListConversations: (r) =>
        q(
          r.payload.all_projects ? [{ ...row("Beta", next), conversation_id: cid }] : [row("Alfa")],
        ),
      GetConversation: () => ({
        request_id: "local",
        result: {
          conversation: { ...row("Beta", next), conversation_id: cid },
          messages: [],
          assistant_turns: [],
          next_cursor: null,
        },
      }),
    },
  });
  function Route() {
    const [scope, setScope] = useState(project);
    return (
      <>
        <output data-testid="scope">{scope}</output>
        <ChatSpace
          transport={b}
          projectId={scope}
          onConfigureModel={vi.fn()}
          onSelectProject={setScope}
        />
      </>
    );
  }
  window.history.replaceState(null, "", "/chat");
  render(<Route />);
  await open();
  await screen.findByText("Alfa");
  await act(async () => {
    fireEvent.click(el("all-projects-toggle"));
    await Promise.resolve();
  });
  await screen.findByText("Beta");
  await hit("history-project-badge");
  expect(screen.getByTestId("scope")).toHaveTextContent(next);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(
    b
      .queries("GetConversation")
      .map((x) => [x.request.project_id, x.request.payload.conversation_id]),
  ).toContainEqual([next, cid]);
});
it("H09 · Une page vide intermédiaire donne accès aux conversations de la page suivante", async () => {
  const b = new FixtureTransport({
    queries: {
      ListConversations: (r) =>
        r.payload.opaque_cursor ? q([row("Alfa")]) : q([row("Beta", next)], "x1"),
    },
  });
  setup(b);
  await screen.findByTestId("chat-history-btn-conversations-suivantes");
  expect(screen.queryByText("Beta")).toBeNull();
  await hit("conversations-suivantes");
  expect(screen.getByText("Alfa")).toBeVisible();
});
it("H10 [96] · Une sélection locale entraîne une lecture sur le même projet", async () => {
  const cid = "10000000-0000-4000-8000-000000000033";
  const b = new FixtureTransport({
    queries: {
      ListConversations: q([{ ...row("Alfa"), conversation_id: cid }]),
      GetConversation: () => ({
        request_id: "local",
        result: {
          conversation: { ...row("Alfa"), conversation_id: cid },
          messages: [],
          assistant_turns: [],
          next_cursor: null,
        },
      }),
    },
  });
  window.history.replaceState(null, "", "/chat");
  render(<ChatSpace transport={b} projectId={project} onConfigureModel={vi.fn()} />);
  await open();
  await screen.findByText("Alfa");
  await hit("history-project-badge");
  expect(
    b
      .queries("GetConversation")
      .map((x) => [x.request.project_id, x.request.payload.conversation_id]),
  ).toContainEqual([project, cid]);
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBe(cid);
});
