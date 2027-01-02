// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import { MissionExchanges } from "../spaces/MissionExchanges";
import { useSpaceCommand } from "../spaces/shared";
const id = (n: number) => "64000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const mission = {
  id: id(2),
  projectId: project,
  title: "Semaine 3",
  state: "active",
  revision: 4,
  ownerRef: "atelier",
  ownerEpoch: 1,
  leaderAgentId: null,
  ownerAgentId: null,
};
const thread = {
  conversation_id: id(3),
  project_id: project,
  mission_id: mission.id,
  title: "Fil principal",
  state: "open",
  revision: 11,
};
const next = { ...thread, conversation_id: id(4), title: "Complément", revision: 2 };
const entry = {
  message_id: id(5),
  author: "uid:21",
  body: "Échéance mardi",
  visible_to_n2: true,
  attachments: [{ id: id(50), kind: "document" }],
};
function receipt(c: GuiCommandInput): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: 12,
    operation_id: null,
  };
}
const q = (result: unknown) => ({ result, request_id: id(6) });
function fail(): never {
  throw Object.assign(new Error("Service temporairement indisponible"), { code: "Busy" });
}
function setup(f: FixtureConfig = {}) {
  return new FixtureTransport({
    queries: {
      ListConversations: q({ items: [thread] }),
      GetConversation: q({ conversation: thread, messages: [entry] }),
      SearchKnowledge: q([]),
      ...f.queries,
    },
    commands: { SendHumanMessage: receipt, ...f.commands },
  });
}
function Panel({
  bus,
  current = mission,
  attempt = 0,
  refresh = () => {},
  loading = false,
}: {
  bus: FixtureTransport;
  current?: typeof mission;
  attempt?: number;
  refresh?: () => void;
  loading?: boolean;
}) {
  const command = useSpaceCommand(bus);
  return (
    <MissionExchanges
      transport={bus}
      projectId={current.projectId}
      mission={loading ? null : current}
      daemonReady
      missionLoading={loading}
      command={command}
      attempt={attempt}
      refresh={refresh}
    />
  );
}
const original = location.href;
afterEach(() => {
  history.replaceState(null, "", original);
});
const key = (id: string) => "mission-exchanges-" + id;
const el = (id: string) => screen.getByTestId(key(id));
const hit = (suffix: string) => fireEvent.click(el("btn-" + suffix));
const input = () => el("input-message-humain");
const type = (body: string) => fireEvent.change(input(), { target: { value: body } });
const send = "envoyer-le-message";
const fresh = "choisir-un-fil-existant";
const cursor = () => new URL(location.href).searchParams.get("msgCursor");
const active = () => new URL(location.href).searchParams.get("conversation");
async function choose(field: string, text: RegExp) {
  const user = userEvent.setup();
  await user.click(el("field-" + field + "-toggle"));
  await user.click(await screen.findByRole("option", { name: text }));
}
async function openRefs() {
  const item = el("disclosure-ajouter-une-reference");
  fireEvent.click(item);
  await waitFor(() => {
    expect(item.closest("details")).toHaveAttribute("open");
  });
}
function detail(id: string) {
  const header = el("disclosure-" + id);
  fireEvent.click(header);
  const details = header.closest("details");
  expect(details).toHaveAttribute("open");
  return details;
}
it("EX01 · Parcourir les métadonnées et les pages puis rétablir l’adresse de départ", async () => {
  const bus = setup({
    queries: {
      GetConversation: (r) =>
        r.payload.opaque_cursor
          ? q({ messages: [{ ...entry, message_id: id(88), body: "Suite", author: id(92) }] })
          : q({ messages: [entry], next_cursor: "messages2" }),
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  expect(detail("references-du-message")).toHaveTextContent(id(50));
  expect(detail("details-du-message")).toHaveTextContent("uid:21");
  hit("page-suivante");
  await screen.findByText("Suite");
  expect(cursor()).toBe("messages2");
  expect(bus.queries("GetConversation").at(-1)?.request).toMatchObject({
    project_id: project,
    payload: { conversation_id: thread.conversation_id, page_size: 40, opaque_cursor: "messages2" },
  });
  expect(screen.getByText("Participant 64000000")).toBeInTheDocument();
  hit("page-precedente");
  await screen.findByText(entry.body);
  expect(cursor()).toBeNull();
  expect(active()).toBe(thread.conversation_id);
});
it("EX02 · Changer de fil après une page de messages conserve séparément curseur et brouillon", async () => {
  const bus = setup({
    queries: {
      ListConversations: (r) =>
        r.payload.opaque_cursor
          ? q({ items: [next] })
          : q({ items: [thread], next_cursor: "fils2" }),
      GetConversation: (r) =>
        q({
          messages: [
            {
              ...entry,
              body:
                r.payload.conversation_id === next.conversation_id
                  ? "Réponse B"
                  : r.payload.opaque_cursor
                    ? "Page A2"
                    : "Page A1",
            },
          ],
          next_cursor: r.payload.opaque_cursor ? null : "m2",
        }),
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText("Page A1");
  type("brouillon du premier fil");
  hit("page-suivante");
  await screen.findByText("Page A2");
  hit("charger-plus-de-fils");
  await waitFor(() => {
    expect(screen.queryByTestId(key("btn-charger-plus-de-fils"))).toBeNull();
  });
  await choose("conversation", /Complément/);
  await screen.findByText("Réponse B");
  expect(input()).toHaveValue("");
  expect(cursor()).toBeNull();
  expect(active()).toBe(next.conversation_id);
  expect(bus.queries("ListConversations").at(-1)?.request.payload).toMatchObject({
    opaque_cursor: "fils2",
    mission_id: mission.id,
  });
  type("sur B");
  await choose("conversation", /Fil principal/);
  await screen.findByText("Page A1");
  expect(input()).toHaveValue("brouillon du premier fil");
});
it("EX03 · Reprendre une recherche indisponible, citer la seconde page puis transmettre exactement une fois", async () => {
  let searches = 0;
  const bus = setup({
    queries: {
      SearchKnowledge: (r) => {
        if (++searches === 1) return fail();
        return r.payload.opaque_cursor
          ? q({ entries: [{ entry_id: id(31), title: "Grille corrigée" }] })
          : q({
              results: [{ entry_id: id(30), title: "Grille provisoire" }],
              next_cursor: "refs2",
              limitations: ["index en cours"],
              coverage_status: "partial",
            });
      },
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  await openRefs();
  fireEvent.click(await screen.findByTestId(key("btn-retry")));
  await screen.findByTestId(key("btn-charger-plus-de-references"));
  expect(el("alert-couverture-des-references-pa")).toHaveTextContent("index en cours");
  hit("charger-plus-de-references");
  await waitFor(() => {
    expect(screen.queryByTestId(key("btn-charger-plus-de-references"))).toBeNull();
  });
  await choose("reference-citee", /Grille corrigée/);
  type("   Revoir le tarif   ");
  bus.hold("SendHumanMessage");
  hit(send);
  fireEvent.submit(el("form-item-l976"));
  expect(bus.commands("SendHumanMessage")).toHaveLength(1);
  expect(bus.commands("SendHumanMessage")[0]?.request).toMatchObject({
    aggregate_id: thread.conversation_id,
    project_id: project,
    expected_revision: 11,
    payload: { body: "Revoir le tarif", citations: [id(31)] },
  });
  expect(bus.queries("SearchKnowledge").at(-1)?.request.payload.opaque_cursor).toBe("refs2");
  await act(() => bus.release("SendHumanMessage"));
  expect(input()).toHaveValue("");
  expect(el("field-reference-citee-input")).toHaveValue("");
});
it("EX04 · La relecture d’une première conversation suit son reçu et son identifiant serveur", async () => {
  let submitted: GuiCommandInput | undefined;
  const bus = setup({
    queries: {
      ListConversations: q({ items: [] }),
      GetConversation: () =>
        q({
          conversation: { ...thread, conversation_id: submitted?.aggregate_id },
          messages: [{ ...entry, body: "Fil créé" }],
        }),
    },
    commands: {
      SendHumanMessage: (r) => {
        submitted = r;
        return receipt(r);
      },
    },
  });
  render(<Panel bus={bus} />);
  await waitFor(() => {
    expect(bus.queries("ListConversations")).toHaveLength(1);
  });
  hit(fresh);
  type("Fil créé");
  hit(send);
  await waitFor(() => {
    expect(bus.queries("GetConversation")).toHaveLength(2);
  });
  await screen.findByText("Fil créé");
  expect(submitted).toMatchObject({
    project_id: project,
    expected_revision: 0,
    payload: { mission_id: mission.id, body: "Fil créé", citations: [] },
  });
  expect(active()).toBe(submitted?.aggregate_id);
  expect(bus.queries("GetConversation").map((c) => c.request.payload.page_size)).toEqual([1, 40]);
});
it("EX05 · Une réponse retardée à l’ouverture ne ramène pas au nouveau fil après choix explicite du fil précédent", async () => {
  const bus = setup();
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  hit(fresh);
  type("Ouverture en cours");
  bus.hold("SendHumanMessage");
  hit(send);
  expect(bus.commands("SendHumanMessage")).toHaveLength(1);
  hit(fresh);
  await screen.findByText(entry.body);
  expect(active()).toBe(thread.conversation_id);
  await act(() => bus.release("SendHumanMessage"));
  expect(active() === thread.conversation_id).toBe(true);
});
it("EX06 · Une saisie plus récente ne disparaît pas quand le message précédent est confirmé", async () => {
  const bus = setup();
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  type("Message 1");
  bus.hold("SendHumanMessage");
  hit(send);
  type("Message 2");
  await act(() => bus.release("SendHumanMessage"));
  expect(input()).toHaveValue("Message 2");
  expect(bus.commands("SendHumanMessage")[0]?.request.payload.body).toBe("Message 1");
});
for (const [code, kind, suffix] of [
  ["EX07", "transitoire", ""],
  ["EX08", "autre mission", "-2"],
  ["EX09", "inconnu", "-3"],
] as const) {
  it(code + " · Une cible directe " + kind + " laisse revenir au fil existant", async () => {
    history.replaceState(
      null,
      "",
      "/conversations?conversation=" + next.conversation_id + "&msgCursor=ancienne-page",
    );
    const bus = setup({
      queries: {
        GetConversation: (r) =>
          r.payload.page_size === 1
            ? kind === "transitoire"
              ? fail()
              : kind === "inconnu"
                ? q({})
                : q({ conversation: { ...next, mission_id: id(19) } })
            : q({ messages: [entry] }),
      },
    });
    render(<Panel bus={bus} />);
    const button = await screen.findByTestId(key("btn-ouvrir-un-autre-fil" + suffix));
    expect(screen.queryByTestId(key("form-item-l976"))).toBeNull();
    fireEvent.click(button);
    await screen.findByText(entry.body);
    expect(active()).toBe(thread.conversation_id);
    expect(cursor()).toBeNull();
    expect(bus.queries("GetConversation").at(-1)?.request.payload.conversation_id).toEqual(
      thread.conversation_id,
    );
  });
}
it("EX10 · Une mission arrivée tardivement conserve sa cible directe après deux tentatives", async () => {
  history.replaceState(null, "", "/conversations?conversation=" + next.conversation_id);
  let attempts = 0;
  const bus = setup({
    queries: {
      GetConversation: (r) =>
        r.payload.page_size === 1
          ? ++attempts === 1
            ? fail()
            : q({ conversation: next })
          : q({ messages: [entry] }),
    },
  });
  const h = render(<Panel bus={bus} loading />);
  expect(bus.queries("ListConversations")).toHaveLength(0);
  h.rerender(<Panel bus={bus} />);
  fireEvent.click(await screen.findByTestId(key("btn-reessayer-la-lecture")));
  await screen.findByText(entry.body);
  expect(active()).toBe(next.conversation_id);
  expect(bus.queries("GetConversation").map((c) => c.request.payload.conversation_id)).toEqual(
    Array(3).fill(next.conversation_id),
  );
});
it("EX11 · Le détail d’un autre fil dans la même mission ne clôt pas la résolution d’un lien explicite", async () => {
  history.replaceState(null, "", "/conversations?conversation=" + next.conversation_id);
  const bus = setup({
    queries: { GetConversation: q({ conversation: thread, messages: [entry] }) },
  });
  await act(async () => {
    render(<Panel bus={bus} />);
    await Promise.resolve();
  });
  expect(bus.queries("GetConversation")[0]?.request.payload.conversation_id).toBe(
    next.conversation_id,
  );
  expect(screen.queryByText(entry.body)).toBeNull();
  expect(
    [
      "direct-conversation-error",
      "direct-conversation-wrong-mission",
      key("btn-ouvrir-un-autre-fil-3"),
    ].some((test) => screen.queryByTestId(test) !== null),
  ).toBe(true);
});
it("EX12 · Un fil local chargé avec les messages d’un voisin ne doit pas montrer la réponse du voisin", async () => {
  const bus = setup({
    queries: {
      GetConversation: q({
        conversation: next,
        messages: [{ ...entry, body: "Réponse destinée au fil B" }],
      }),
    },
  });
  await act(async () => {
    render(<Panel bus={bus} />);
    await Promise.resolve();
  });
  expect(bus.queries("GetConversation")[0]?.request.payload.conversation_id).toBe(
    thread.conversation_id,
  );
  expect(screen.queryByText("Réponse destinée au fil B") === null).toBe(true);
});
it("EX13 · Une relecture des fils après indisponibilité puis des messages restaure le panneau", async () => {
  let stage = 0;
  const refresh = vi.fn();
  const bus = setup({
    queries: {
      ListConversations: () => (stage === 0 ? fail() : q([thread])),
      GetConversation: () => (stage === 1 ? fail() : q({ messages: [entry] })),
    },
  });
  const h = render(<Panel bus={bus} refresh={refresh} />);
  fireEvent.click(await screen.findByTestId(key("query-item-l792-retry")));
  expect(refresh).toHaveBeenCalledOnce();
  stage = 1;
  h.rerender(<Panel bus={bus} attempt={1} refresh={refresh} />);
  const retry = await screen.findByTestId(key("query-item-l268-retry"));
  const technical = el("query-item-l268-error-details");
  fireEvent.click(technical);
  expect(technical.closest("details")).toHaveTextContent("Busy");
  fireEvent.click(retry);
  expect(refresh).toHaveBeenCalledTimes(2);
  stage = 2;
  h.rerender(<Panel bus={bus} attempt={2} refresh={refresh} />);
  await screen.findByText(entry.body);
  expect(bus.queries("GetConversation")).toHaveLength(2);
});
it("EX14 · L’action de démarrage d’un fil visible depuis le panneau anglais est traduite", async () => {
  const bus = setup();
  render(
    <I18nProvider initialLocale="en">
      <Panel bus={bus} />
    </I18nProvider>,
  );
  await screen.findByText(entry.body);
  expect(el("btn-" + fresh).textContent.trim()).toMatch(/start|new|create/i);
});
it("EX15 · Une réponse d’envoi refusée conserve le texte du message et sa citation", async () => {
  const bus = setup({
    commands: { SendHumanMessage: (r) => ({ ...receipt(r), state: "rejected" }) },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  await openRefs();
  fireEvent.change(el("field-reference-citee-input"), { target: { value: "piece:lot-A" } });
  type("Toujours à relire");
  await act(async () => {
    hit(send);
    await Promise.resolve();
  });
  expect(bus.commands("SendHumanMessage")[0]?.request.payload.citations).toEqual(["piece:lot-A"]);
  expect(input()).toHaveValue("Toujours à relire");
  expect(el("field-reference-citee-input")).toHaveValue("piece:lot-A");
});
it("EX16 · Un fil archivé est consultable et permet de préparer une nouvelle discussion", async () => {
  const bus = setup({
    queries: { ListConversations: q({ items: [{ ...thread, state: "archived" }] }) },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  expect(screen.queryByTestId(key("input-message-humain"))).toBeNull();
  hit("commencer-un-nouveau-fil");
  expect(active()).toBeNull();
  expect(input()).toHaveValue("");
  type("nouveau départ");
  expect(el("btn-" + send)).toBeEnabled();
  expect(bus.commands("SendHumanMessage")).toHaveLength(0);
});
it("EX17 · Un premier échec de page ne retire pas le choix du fil et la reprise conserve le curseur", async () => {
  let count = 0;
  const bus = setup({
    queries: {
      ListConversations: (r) =>
        r.payload.opaque_cursor
          ? ++count === 1
            ? fail()
            : q({ conversations: [next] })
          : q({ items: [thread], next_cursor: "second" }),
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  hit("charger-plus-de-fils");
  await screen.findByTestId(key("alert-impossible-de-charger-les-fi"));
  expect(active()).toBe(thread.conversation_id);
  hit("charger-plus-de-fils");
  await waitFor(() => {
    expect(screen.queryByTestId(key("btn-charger-plus-de-fils"))).toBeNull();
  });
  await choose("conversation", /Complément/);
  expect(active()).toBe(next.conversation_id);
  expect(bus.queries("ListConversations").map((r) => r.request.payload.opaque_cursor)).toEqual([
    undefined,
    "second",
    "second",
  ]);
});
it("EX18 · Une page de références indisponible se recharge sans effacer le corps en préparation", async () => {
  let count = 0;
  const bus = setup({
    queries: {
      SearchKnowledge: (r) =>
        r.payload.opaque_cursor
          ? ++count === 1
            ? fail()
            : q({ items: [{ entry_id: id(53), title: "Fiche projet" }] })
          : q({ items: [], next_cursor: "suite" }),
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText(entry.body);
  type("À contrôler");
  await openRefs();
  fireEvent.click(await screen.findByTestId(key("btn-charger-plus-de-references")));
  await screen.findByTestId(key("alert-echec-du-chargement-des-refe"));
  hit("charger-plus-de-references");
  await waitFor(() => {
    expect(screen.queryByTestId(key("btn-charger-plus-de-references"))).toBeNull();
  });
  await choose("reference-citee", /Fiche projet/);
  expect(input()).toHaveValue("À contrôler");
  expect(el("field-reference-citee-input")).toHaveValue("Fiche projet");
  expect(bus.queries("SearchKnowledge").map((r) => r.request.payload.opaque_cursor)).toEqual([
    undefined,
    "suite",
    "suite",
  ]);
});
it("EX19 · Le retour navigateur sur une page déjà visitée conserve le fil et son repère exact", async () => {
  const bus = setup({
    queries: {
      GetConversation: (r) =>
        q({
          messages: [
            { ...entry, body: r.payload.opaque_cursor === "m2" ? "Entrée 2" : "Entrée 1" },
          ],
          next_cursor: r.payload.opaque_cursor ? null : "m2",
        }),
    },
  });
  render(<Panel bus={bus} />);
  await screen.findByText("Entrée 1");
  hit("page-suivante");
  await screen.findByText("Entrée 2");
  const second = location.href;
  hit("page-precedente");
  await screen.findByText("Entrée 1");
  act(() => {
    history.replaceState(null, "", second);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await screen.findByText("Entrée 2");
  expect(cursor()).toBe("m2");
  expect(active()).toBe(thread.conversation_id);
});
