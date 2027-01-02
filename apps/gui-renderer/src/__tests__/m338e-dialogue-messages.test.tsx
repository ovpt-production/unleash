// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatSender } from "../spaces/chat/useChatSend";
import { ChatSendStatus } from "../spaces/chat/ChatSendStatus";
import { ChatProvenance, ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import { ChatMessageView, formatParticipantDetail } from "../spaces/chat/ChatMessageView";
import { ChatMarkdown, CopyText } from "../spaces/chat/ChatMarkdown";
import { assistantTurn, chatMessage } from "../spaces/chat/chatViews";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const project = "40000000-0000-4000-8000-000000000033";
const cmd = {
  command_id: "cmd-1",
  aggregate_id: "msg-1",
  project_id: project,
  expected_revision: 3,
  payload: {},
};
const turn = (state: string, reason: string | null = null) =>
  assistantTurn({
    turn_id: "t1",
    state,
    message_id: "m1",
    invocation_id: "inv1",
    profile_id: "one",
    profile_version: 1,
    model_id: "gpt-6-luna",
    data_locality: "local_only",
    reason,
  });
const el = (s: string) => screen.getByTestId("chat-send-status-" + s);
function sender(state: ChatSender["state"]) {
  return {
    state,
    locked: true,
    checking: false,
    submit: vi.fn(),
    verify: vi.fn(),
    retry: vi.fn(),
    reset: vi.fn(),
  } satisfies ChatSender;
}
function show(detail: HTMLElement, expected: string) {
  const box = must(detail.closest("details"));
  expect(box.open).toBe(false);
  fireEvent.click(detail);
  expect(box.open).toBe(true);
  expect(box).toHaveTextContent(expected);
  fireEvent.click(detail);
  expect(box.open).toBe(false);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setActiveLocale("fr", { persist: false });
});
it("M01 [287] · Le refus montre son libellé et la partie technique seulement sur commande", () => {
  render(
    <ChatSendStatus
      active
      sender={sender({
        kind: "refused",
        code: "blocked",
        details: "R-3",
        reason: "budget_exhausted",
      })}
    />,
  );
  expect(el("alert-item-l72").querySelector("p")).toHaveTextContent(/budget/i);
  show(el("disclosure-technical-details"), "R-3");
});
it("M02 [288,289] · Relancer une seule fois après reprise du service et lire les détails", () => {
  const s = sender({ kind: "retryable", command: cmd, details: "503 envoi non démarré" });
  const root = render(<ChatSendStatus active={false} sender={s} />);
  const retry = el("btn-reessayer-cet-envoi");
  fireEvent.click(retry);
  expect(s.retry).not.toHaveBeenCalled();
  root.rerender(<ChatSendStatus active sender={s} />);
  show(el("disclosure-technical-details-2"), "503 envoi non démarré");
  fireEvent.click(retry);
  expect(s.retry).toHaveBeenCalledOnce();
  expect(s.submit).not.toHaveBeenCalled();
});
it("M03 [290,291,292] · Un reçu historique se vérifie sans réémettre et peut être isolé", () => {
  const s = sender({ kind: "unknown", command: cmd, details: "historique", check: "historical" });
  const isolate = vi.fn();
  const root = render(<ChatSendStatus active sender={s} onIsolateUnknown={isolate} />);
  show(el("disclosure-technical-details-3"), cmd.command_id);
  fireEvent.click(el("btn-verifying"));
  expect(s.verify).toHaveBeenCalledOnce();
  root.rerender(
    <ChatSendStatus active sender={{ ...s, checking: true }} onIsolateUnknown={isolate} />,
  );
  expect(el("btn-verifying")).toBeDisabled();
  root.rerender(<ChatSendStatus active sender={s} onIsolateUnknown={isolate} />);
  fireEvent.click(el("btn-conserver-le-suivi-et-ouvrir"));
  expect(isolate).toHaveBeenCalledOnce();
  expect(s.retry).not.toHaveBeenCalled();
});
it("M04 [293,295,296,297] · Reprendre le texte, réémettre et actualiser sont trois actions distinctes", () => {
  const refresh = vi.fn(),
    retry = vi.fn(),
    direct = vi.fn();
  const props = {
    transport: new FixtureTransport({}),
    projectId: project,
    onRefresh: refresh,
    onRetry: retry,
    onDirectRetry: direct,
  };
  const view = render(
    <ChatTurnStatus {...props} turn={turn("failed", "conversation_output_truncated")} />,
  );
  show(
    screen.getByTestId("chat-turn-status-disclosure-motif-technique"),
    "conversation_output_truncated",
  );
  fireEvent.click(screen.getByTestId("chat-turn-status-btn-reprendre-cette-question"));
  expect(retry).toHaveBeenCalledOnce();
  expect(direct).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("chat-turn-retry-direct"));
  expect(direct).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByTestId("chat-turn-status-btn-actualiser-le-fil"));
  expect(refresh).toHaveBeenCalledOnce();
  view.rerender(
    <ChatTurnStatus
      {...props}
      turn={turn("cancelled")}
      canRetry={false}
      retryDisabledReason="Archivé"
    />,
  );
  expect(screen.queryByTestId("chat-turn-retry-direct")).toBeNull();
  expect(screen.getByText("Archivé")).toBeVisible();
  view.rerender(<ChatTurnStatus {...props} turn={turn("succeeded")} />);
  expect(view.container).toBeEmptyDOMElement();
});
function stopFixture(mismatch = false) {
  const bus = new FixtureTransport({
    queries: {
      GetInvocation: {
        request_id: "local",
        result: { invocation_id: mismatch ? "inv2" : "inv1", revision: 9 },
      },
    },
    commands: {
      RequestInterruption: (r) => ({
        command_id: r.command_id,
        receipt_id: "r",
        aggregate_id: r.aggregate_id,
        state: "accepted",
        new_revision: 10,
        accepted_at: "2027-01-01T10:00:00Z",
        event_cursor: { stream_id: "s", sequence: 2 },
        operation_id: null,
      }),
    },
  });
  const refresh = vi.fn();
  render(
    <ChatTurnStatus
      transport={bus}
      turn={turn("running")}
      projectId={project}
      onRetry={vi.fn()}
      onRefresh={refresh}
    />,
  );
  return {
    bus,
    refresh,
    button: screen.getByTestId("chat-turn-status-btn-lecture-de-la-generation"),
  };
}
it("M05 [294] · Une seule interruption sur la révision relue, double clic en vol compris", async () => {
  const { bus, button, refresh } = stopFixture();
  bus.hold("GetInvocation");
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(bus.queries("GetInvocation")).toHaveLength(1);
  expect(bus.commands("RequestInterruption")).toHaveLength(0);
  await act(async () => {
    await bus.release("GetInvocation");
  });
  expect(bus.commands("RequestInterruption")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: "inv1",
    expected_revision: 9,
    payload: { target_id: "inv1" },
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(button).toBeDisabled();
});
it("M06 · Une révision retournée pour une autre génération ne doit pas servir à l’interruption", async () => {
  const { bus, button } = stopFixture(true);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
  expect(bus.queries("GetInvocation")[0]?.request.payload.invocation_id).toBe("inv1");
  expect(bus.commands("RequestInterruption")).toHaveLength(0);
});
it("M07 · L’explication de la réponse tronquée suit la langue du lecteur", () => {
  setActiveLocale("en", { persist: false });
  const view = render(
    <ChatTurnStatus
      transport={new FixtureTransport({})}
      turn={turn("failed", "conversation_output_truncated")}
      projectId={project}
      onRetry={vi.fn()}
      onRefresh={vi.fn()}
    />,
  );
  expect(view.container).not.toHaveTextContent("La réponse a atteint la limite de jetons.");
});
const item = chatMessage({
  message_id: "m3",
  author: "assistant",
  body: "Source Atlas",
  created_at_ms: 1798761600000,
  attachments: [],
});
const ast = { truncated: false, total_nodes: 4, blocked_raw_html_count: 0, blocked_url_count: 0 };
const href = "https://example.test/rapport?version=3#page7";
function bus() {
  return new FixtureTransport({
    markdown: {
      ...ast,
      blocks: [
        {
          kind: "paragraph",
          children: [
            { kind: "link", title: "Pièce", href, children: [{ kind: "text", text: "page 7" }] },
          ],
        },
      ],
    },
  });
}
it("M08 [247,248,249] · La citation vise la version attendue, les commandes copient et transforment la réponse", async () => {
  const onTransform = vi.fn();
  const copy = vi.fn(() => Promise.resolve(undefined));
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copy }, configurable: true });
  try {
    render(
      <ChatMessageView item={item} mine={false} transport={bus()} onTransform={onTransform} />,
    );
    const link = await screen.findByRole("link", { name: "page 7" });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
    const followed = vi.fn();
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      followed((ev.currentTarget as HTMLAnchorElement).href);
    });
    fireEvent.click(link);
    expect(followed).toHaveBeenCalledWith(href);
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-markdown-btn-item-l34"));
      await Promise.resolve();
    });
    expect(copy).toHaveBeenCalledExactlyOnceWith(item.body);
    expect(screen.getByTestId("chat-markdown-alert-item-l42")).toBeVisible();
    fireEvent.click(screen.getByTestId("chat-message-view-btn-transformer-en-workflow"));
    expect(onTransform).toHaveBeenCalledOnce();
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});
it("M09 · Le libellé de la réponse de l’utilisateur et les références sont localisés sous EN", () => {
  setActiveLocale("en", { persist: false });
  const view = render(
    <ChatMessageView
      mine
      transport={bus()}
      item={{
        ...item,
        author: "operator",
        attachments: [
          { kind: "project", id: "a" },
          { kind: "skill_version", id: "S", version: "2" },
          { kind: "provider_profile", id: "P" },
        ],
      }}
    />,
  );
  expect(view.container.textContent).not.toMatch(/Vous|Profil de modèle|Projet|Compétence/);
});
it("M10 · Une copie déjà acquittée doit perdre son retour visuel quand le texte change", async () => {
  const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn(() => Promise.resolve(undefined)) },
    configurable: true,
  });
  try {
    const v = render(<CopyText text="Ancienne réponse" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button"));
      await Promise.resolve();
    });
    expect(screen.getByRole("status")).toBeVisible();
    v.rerender(<CopyText text="Nouvelle réponse" />);
    expect(screen.queryByRole("status")).toBeNull();
  } finally {
    if (old) Object.defineProperty(navigator, "clipboard", old);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});
it("M11 · Quand l’analyse ne répond pas, le texte du message reste lisible", async () => {
  const t = new FixtureTransport({
    markdown: () => {
      throw new Error("Conversion interrompue");
    },
  });
  render(<ChatMarkdown transport={t} body="Bilan à relire" />);
  expect(await screen.findByText("Bilan à relire")).toBeVisible();
});
it("M12 · La provenance affiche les mesures disponibles uniquement", () => {
  const v = render(
    <ChatProvenance
      turn={{
        ...turn("succeeded"),
        outputTokens: 1,
        inputTokens: 0,
        latencyMs: 28,
        observedLocality: "remote",
      }}
    />,
  );
  expect(v.container).toHaveTextContent("gpt-6-luna");
  expect(v.container).toHaveTextContent("28");
  v.rerender(
    <ChatProvenance
      turn={{
        ...turn("succeeded"),
        outputTokens: 3,
        inputTokens: 2,
        observedLocality: "local_only",
      }}
    />,
  );
  expect(v.container).toHaveTextContent("3");
  expect(v.container).not.toHaveTextContent("28");
  expect(formatParticipantDetail("uid:7")).toContain("7");
  expect(formatParticipantDetail("agent:")).toBe("agent:");
  expect(formatParticipantDetail("agent: service")).toBe("Agent service");
  expect(formatParticipantDetail("équipe: support")).toBe("support (équipe)");
  expect(formatParticipantDetail("operator")).toBeNull();
});
