// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { ChatSpace } from "../spaces/ChatSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import * as markdown from "../utils/markdownExport";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const project = "24000000-0000-4000-8000-000000000033",
  other = "34000000-0000-4000-8000-000000000034";
const q = (result: unknown) => ({ request_id: other, result });
const page = (items: unknown[], next_cursor: string | null = null) => q({ items, next_cursor });
const el = (s: string) => screen.getByTestId(s);
const press = async (s: string) => {
  const a = await screen.findByTestId(s);
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const mark = (s: string) => press("chat-ref-checkbox-" + s);
const filter = (s: string) => press("chat-ref-filter-" + s);
const more = "chat-ref-multi-list";
const ops = ["ListWorkflows", "SearchSkills", "SearchKnowledge"] as const;
function picker(initial = false) {
  let broken = initial;
  const reply = (value: ReturnType<typeof q>) => {
    if (broken) throw new Error("Hors ligne");
    return value;
  };
  const b = new FixtureTransport({
    queries: {
      ListProjects: () => reply(q([{ project_id: project, name: "Atlas" }])),
      ListWorkflows: (r) =>
        reply(
          page(
            [
              {
                workflow_id: "wf",
                workflow_version_id: r.payload.opaque_cursor ? "w2" : "w1",
                name: "Rapport",
                version: 2,
                digest: "empreinte",
              },
            ],
            r.payload.opaque_cursor ? null : "w+",
          ),
        ),
      SearchSkills: (r) =>
        reply(
          page(
            [{ id: "skill.s", version_id: r.payload.opaque_cursor ? "s2" : "s1", version: 1 }],
            r.payload.opaque_cursor ? null : "s+",
          ),
        ),
      SearchKnowledge: (r) =>
        reply(
          page(
            [
              {
                entry_id: r.payload.opaque_cursor ? "k2" : "k1",
                title: "Détail",
                kind: "file",
                confidence: "unverified",
                freshness: "unknown",
              },
            ],
            r.payload.opaque_cursor ? null : "k+",
          ),
        ),
    },
  });
  const one = vi.fn<(ref: { attachment: { id: string } }) => void>(),
    close = vi.fn();
  const view = (p: string) => (
    <ChatReferencePicker transport={b} projectId={p} onSelect={one} onClose={close} />
  );
  const dom = render(view(project));
  const counts = () => ops.map((op) => b.queries(op).length);
  return {
    b,
    one,
    close,
    counts,
    fail: (bad: boolean) => {
      broken = bad;
    },
    scope: (p: string) => {
      dom.rerender(view(p));
    },
  };
}
async function scroll(pos: number) {
  const list = await screen.findByTestId(more);
  Object.defineProperties(list, {
    scrollTop: { configurable: true, value: pos },
    scrollHeight: { configurable: true, value: 700 },
    clientHeight: { configurable: true, value: 200 },
  });
  await act(async () => {
    fireEvent.scroll(list);
    await Promise.resolve();
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/chat");
});
it("N01 · Défilement à 25 puis 24 pixels de la fin, trois pages en vol et aucun doublon", async () => {
  const x = picker();
  await scroll(475);
  expect(x.counts()).toEqual([1, 1, 1]);
  for (const op of ops) x.b.hold(op);
  await scroll(476);
  await scroll(499);
  expect(x.counts()).toEqual([2, 2, 2]);
  await act(async () => {
    for (const op of ops) await x.b.release(op);
    await Promise.resolve();
  });
  await scroll(500);
  expect(x.counts()).toEqual([2, 2, 2]);
  for (const id of ["w2", "s2", "k2"]) expect(el("chat-ref-checkbox-" + id)).toBeVisible();
});
it("N02 · Trois filtres indépendants ne chargent que leur propre page supplémentaire", async () => {
  const x = picker();
  await screen.findByTestId(more);
  await filter("workflows");
  await scroll(500);
  expect(x.counts()).toEqual([2, 1, 1]);
  await filter("skills");
  await scroll(500);
  expect(x.counts()).toEqual([2, 2, 1]);
  await filter("knowledge");
  await scroll(500);
  expect(x.counts()).toEqual([2, 2, 2]);
  await filter("all");
  await mark("k2");
  await mark("w2");
  await press("chat-ref-confirm-multi");
  expect(x.one.mock.calls.map((c) => c[0].attachment.id)).toEqual(["k2", "w2"]);
});
it("N03 · Quatre sources indisponibles se restaurent ensemble sans sélection parasite", async () => {
  const x = picker(true);
  expect(await screen.findByTestId("chat-reference-picker-alert-item-l678")).toBeVisible();
  x.fail(false);
  await press("chat-reference-picker-btn-reessayer-les-sources-en-ech");
  expect(x.counts()).toEqual([2, 2, 2]);
  expect(x.b.queries("ListProjects")).toHaveLength(2);
  expect(screen.queryByTestId("chat-reference-picker-alert-item-l678")).toBeNull();
  expect(screen.queryByTestId("chat-ref-confirm-multi")).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(x.one).not.toHaveBeenCalled();
  expect(x.close).toHaveBeenCalledOnce();
});
it("N04 · Cliquer en dehors du sélecteur ferme sans attacher le choix en cours", async () => {
  const x = picker();
  await mark("w1");
  const overlay = must(document.querySelector<HTMLElement>(".chat-overlay"));
  await userEvent.click(overlay);
  expect(x.close).toHaveBeenCalledOnce();
  expect(x.one).not.toHaveBeenCalled();
});
it("N05 · Changer de projet en cours de chargement ne réintroduit pas les versions précédentes", async () => {
  const x = picker();
  await screen.findByTestId(more);
  for (const op of ops) x.b.hold(op);
  await scroll(500);
  x.scope(other);
  await act(async () => {
    for (const op of ops) await x.b.release(op);
    await Promise.resolve();
  });
  expect(x.b.queries("ListWorkflows").at(-1)?.request.project_id).toBe(other);
  expect(screen.queryByTestId("chat-ref-checkbox-w2")).toBeNull();
  expect(screen.queryByTestId("chat-ref-checkbox-k2")).toBeNull();
});
it("N06 · Un défaut tardif des anciennes pages ne doit pas masquer les nouveaux résultats", async () => {
  const x = picker();
  await screen.findByTestId(more);
  for (const op of ops) x.b.hold(op);
  await scroll(500);
  x.scope(other);
  x.fail(true);
  await act(async () => {
    for (const op of ops) await x.b.release(op);
    await Promise.resolve();
  });
  x.fail(false);
  const retry = screen.queryByTestId("chat-reference-picker-btn-reessayer-les-sources-en-ech");
  if (retry) await press("chat-reference-picker-btn-reessayer-les-sources-en-ech");
  expect(await screen.findByTestId(more)).toBeVisible();
  expect(
    screen.queryByTestId("chat-reference-picker-alert-impossible-de-charger-la-pag"),
  ).toBeNull();
});
function drawer(legacy = false) {
  const b = new FixtureTransport({
    queries: {
      ListConversations: page([]),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      ReadSettings: q({}),
    },
  });
  const listeners = new Set<() => void>();
  let compact = true;
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      get matches() {
        return media.includes("max-width") ? compact : !compact;
      },
      media,
      addEventListener: legacy ? undefined : (_event: string, f: () => void) => listeners.add(f),
      removeEventListener: legacy
        ? undefined
        : (_event: string, f: () => void) => listeners.delete(f),
      addListener: (f: () => void) => listeners.add(f),
      removeListener: (f: () => void) => listeners.delete(f),
    })),
  );
  const view = render(
    <ChatSpace
      transport={b}
      projectId={project}
      onConfigureModel={vi.fn()}
      onSelectProject={vi.fn()}
    />,
  );
  return {
    view,
    wide: () => {
      compact = false;
      for (const listener of listeners) listener();
    },
  };
}
it("N07 · Le clavier reste dans le tiroir étroit dans les deux sens et la création rend le focus à la saisie", async () => {
  drawer();
  await press("chat-btn-historique");
  const sheet = must(
    el("chat-history-mobile-drawer").querySelector<HTMLElement>(".chat-history-mobile-sheet"),
  );
  const controls = Array.from(
    sheet.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled])"),
  );
  expect(controls.length).toBeGreaterThan(1);
  act(() => {
    must(controls[0]).focus();
  });
  fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
  expect(controls.at(-1)).toHaveFocus();
  fireEvent.keyDown(document, { key: "Tab" });
  expect(controls[0]).toHaveFocus();
  await press("chat-history-btn-nouvelle-question");
  expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
  expect(el("chat-composer-input")).toHaveFocus();
});
it("N08 · Élargir une fenêtre avec historique ouvert transforme le tiroir en panneau latéral", async () => {
  const x = drawer();
  await press("chat-btn-historique");
  expect(el("chat-history-mobile-drawer")).toBeVisible();
  act(() => {
    x.wide();
  });
  expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
  expect(el("chat-history-btn-nouvelle-question")).toBeVisible();
  expect(el("chat-btn-historique")).toHaveAttribute("aria-expanded", "true");
});
it("N09 · Le service de l’espace peut être indisponible en démonstration sans masquer les suggestions ou envoyer une requête", () => {
  const b = new FixtureTransport({});
  function Demo() {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...env, runtimeMode: "web" }}>
        <ChatSpace transport={b} projectId={project} demoMode onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>
    );
  }
  render(<Demo />);
  expect(el("chat-composer-send")).toBeDisabled();
  expect(b.commands("SendHumanMessage")).toHaveLength(0);
  expect(screen.getAllByTestId("chat-btn-item-l1789").length).toBeGreaterThanOrEqual(2);
});
it("N10 · Un export restitue la provenance du modèle et conserve les interlocuteurs du fil", async () => {
  window.sessionStorage.setItem("unleash.chat.thread." + project, other);
  const reply = {
    conversation: {
      conversation_id: other,
      project_id: project,
      state: "open",
      title: "Jour 1",
      revision: 9,
      created_at_ms: 1798761600000,
      updated_at_ms: 1798761622000,
    },
    messages: ["system", "uid:7", "assistant", "agent:service"].map((author, i) => ({
      author,
      message_id: "msg-" + String(i),
      body: "Ligne " + String(i),
      created_at_ms: 1798761600000 + i,
      attachments: [],
    })),
    assistant_turns: [
      {
        turn_id: "t",
        message_id: "msg-1",
        response_message_id: "msg-2",
        state: "succeeded",
        invocation_id: other,
        profile_id: project,
        profile_version: 2,
        model_id: "Atlas-Local",
        data_locality: "local_only",
      },
    ],
    next_cursor: null,
  };
  const b = new FixtureTransport({
    queries: {
      GetConversation: q(reply),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
    },
  });
  const download = vi.spyOn(markdown, "downloadMarkdownFile").mockReturnValue(true);
  render(
    <ChatSpace transport={b} projectId={project} operatorUid={7} onConfigureModel={vi.fn()} />,
  );
  await press("chat-export-markdown");
  const content = must(download.mock.calls[0])[1];
  expect(content).toContain("Assistant (Atlas-Local)");
  expect(content).toContain("Système");
  expect(content).toMatch(/Ligne 0[\s\S]+Ligne 1[\s\S]+Ligne 2[\s\S]+Ligne 3/);
  await waitFor(() => {
    expect(download).toHaveBeenCalledTimes(1);
  });
});

it("N11 · Sur un environnement sans écouteur moderne, le tiroir peut toujours être fermé explicitement", async () => {
  drawer(true);
  await press("chat-btn-historique");
  expect(el("chat-history-mobile-drawer")).toBeVisible();
  await press("chat-btn-fermer-l-historique");
  expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
});
