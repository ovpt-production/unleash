// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatMessageView } from "../spaces/chat/ChatMessageView";
import { ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import { chatMessage, assistantTurn } from "../spaces/chat/chatViews";
import { createWebTransportAdapter } from "../ipc/webBridge";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale, t } from "../i18n";

const href = "https://scribe.example/doc/doc-12?ver=3#page=5";
const body = "Total : 42 € [facture, page 5](" + href + ")";
const answer = chatMessage({
  message_id: "m2",
  author: "assistant",
  body,
  attachments: [],
  created_at_ms: 1798761600000,
});
const turn = assistantTurn({
  turn_id: "t2",
  state: "failed",
  message_id: "m1",
  invocation_id: "invocation",
  model_id: "local",
  profile_version: 1,
  profile_id: "one",
  data_locality: "local_only",
  reason: "BUDGET_EXHAUSTED",
});
const blank = {
  blocks: [],
  truncated: false,
  total_nodes: 0,
  blocked_raw_html_count: 0,
  blocked_url_count: 0,
};
const citation = {
  ...blank,
  total_nodes: 4,
  blocks: [
    {
      kind: "paragraph",
      children: [
        { kind: "text", text: "Total : 42 € " },
        { kind: "link", children: [{ kind: "text", text: "facture, page 5" }], href, title: null },
      ],
    },
  ],
};

afterEach(() => {
  act(() => {
    setActiveLocale("fr", { persist: false });
  });
  vi.restoreAllMocks();
});

it.each(["ok", "offline", "empty"] as const)(
  "B024 / answer remains readable if the formatting service responds %s",
  async (mode) => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        mode === "offline"
          ? new Response("", { status: 503 })
          : Response.json(mode === "ok" ? citation : blank),
      ),
    );
    const transport = createWebTransportAdapter({ fetchImpl });
    await act(async () => {
      render(<ChatMessageView item={answer} mine={false} transport={transport} />);
      await Promise.resolve();
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, opts] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/markdown");
    expect(JSON.parse(typeof opts?.body === "string" ? opts.body : "{}")).toEqual({
      markdown: body,
    });
    const visible = screen.getByRole("article").textContent;
    expect(visible).toContain("42 €");
    if (mode === "ok") expect(screen.getByRole("link")).toHaveAttribute("href", href);
    else expect(visible).toContain(href);
  },
);

it("B025 / the citation link description follows the selected language", async () => {
  setActiveLocale("en", { persist: false });
  const transport = createWebTransportAdapter({
    fetchImpl: () => Promise.resolve(Response.json(citation)),
  });
  render(<ChatMessageView item={answer} mine={false} transport={transport} />);
  const link = await screen.findByRole("link");
  expect(link).toHaveAttribute("href", href);
  expect(link.getAttribute("title")).toMatch(/new tab/i);
});

it("B026 / the live language switch updates the specific budget explanation", () => {
  const transport = new FixtureTransport();
  const show = () => (
    <ChatTurnStatus
      turn={turn}
      projectId="p"
      transport={transport}
      onRefresh={vi.fn()}
      onRetry={vi.fn()}
    />
  );
  const h = render(show());
  const label = () => t("ui.spaces.chat.ChatTurnStatus.le_budget_configure_pour_ce__4eab06");
  expect(screen.getByText(label())).toBeVisible();
  act(() => {
    setActiveLocale("en", { persist: false });
  });
  h.rerender(show());
  expect(label()).toContain("configured budget");
  expect(h.container.textContent).toContain(label());
});

it("control / a slower previous Markdown response cannot overwrite the next answer", async () => {
  let finish: (value: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(Response.json(citation));
  const transport = createWebTransportAdapter({ fetchImpl });
  const h = render(
    <ChatMessageView
      item={{ ...answer, id: "m1", body: "ancienne valeur" }}
      mine={false}
      transport={transport}
    />,
  );
  h.rerender(<ChatMessageView item={answer} mine={false} transport={transport} />);
  await screen.findByRole("link");
  await act(async () => {
    finish(Response.json(blank));
    await pending;
  });
  expect(screen.getByRole("link")).toHaveAttribute("href", href);
});

it("control / interrupt a generating turn by invocation revision only once", async () => {
  const bus = new FixtureTransport({
    queries: {
      GetInvocation: { request_id: "q", result: { invocation_id: turn.invocationId, revision: 7 } },
    },
    commands: {
      RequestInterruption: (cmd) => ({
        command_id: cmd.command_id,
        receipt_id: "r",
        aggregate_id: cmd.aggregate_id,
        state: "accepted",
        new_revision: 8,
        accepted_at: "2027-01-01T10:00:00Z",
        event_cursor: { stream_id: "s", sequence: 2 },
        operation_id: null,
      }),
    },
  });
  const refresh = vi.fn();
  render(
    <ChatTurnStatus
      turn={{ ...turn, state: "running", reason: null }}
      projectId="p"
      transport={bus}
      onRefresh={refresh}
      onRetry={vi.fn()}
    />,
  );
  const stop = screen.getByTestId("chat-turn-status-btn-lecture-de-la-generation");
  fireEvent.click(stop);
  fireEvent.click(stop);
  await waitFor(() => {
    expect(refresh).toHaveBeenCalledOnce();
  });
  expect(bus.commands("RequestInterruption")).toHaveLength(1);
  expect(bus.commands("RequestInterruption")[0]?.request).toMatchObject({
    expected_revision: 7,
    aggregate_id: turn.invocationId,
    payload: { target_id: turn.invocationId },
  });
  expect(stop).toBeDisabled();
});
