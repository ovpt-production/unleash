// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSpace } from "../spaces/ChatSpace";
import { useChatThread } from "../spaces/chat/useChatThread";
import { useChatSend } from "../spaces/chat/useChatSend";
import { FixtureTransport } from "../test/fixtureTransport";
import * as markdown from "../utils/markdownExport";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";

const id = (n: number) => "10000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const project = id(200),
  thread = id(201);
const EPOCH = 1798761600000;
const page = (total: number, before: number | null, generating = false): QueryResponse => {
  const end = before ?? total;
  const start = Math.max(end - 40, 0);
  return {
    request_id: id(211),
    watermark: { stream_id: id(203), sequence: total },
    result: {
      conversation: {
        conversation_id: thread,
        project_id: project,
        title: "Contrôle des sources",
        state: "open",
        revision: total + 1,
        created_at_ms: EPOCH,
        updated_at_ms: EPOCH + total,
      },
      messages: Array.from({ length: end - start }, (_, i) => {
        const pos = start + i + 1;
        return {
          message_id: id(pos),
          author: "uid:7",
          body: "note n°" + String(pos) + " !",
          created_at_ms: EPOCH + pos,
          attachments:
            pos === 1 ? [{ kind: "skill_version", id: "outil_facture", version: "17" }] : [],
        };
      }),
      assistant_turns:
        generating && before === null
          ? [
              {
                turn_id: id(110),
                message_id: id(total),
                invocation_id: id(111),
                profile_id: id(112),
                state: "running",
                profile_version: 1,
                model_id: "local",
                data_locality: "local_only",
              },
            ]
          : [],
      next_cursor: start > 0 ? "tail_before_" + String(start) : null,
    },
  };
};
const transportFor = (count: number) =>
  new FixtureTransport({
    queries: {
      GetConversation: ({ payload }) =>
        page(
          count,
          payload.opaque_cursor === "tail"
            ? null
            : Number(String(payload.opaque_cursor).split("_").pop()),
        ),
    },
  });
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/chat");
  window.sessionStorage.setItem("unleash.chat.thread." + project, thread);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({}))),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("B001 / browsing previous messages survives the assistant poll and its final revision", async () => {
  vi.useFakeTimers();
  let total = 43;
  const transport = new FixtureTransport({
    queries: {
      GetConversation: ({ payload }) =>
        payload.opaque_cursor === "tail" ? page(total, null, total === 43) : page(total, 3),
    },
  });
  const h = renderHook(() => useChatThread(transport, project, thread, 0));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(h.result.current.olderCursor).toBe("tail_before_3");
  await act(async () => {
    await h.result.current.loadOlderPages();
  });
  const read = () => {
    const current = h.result.current.reading;
    if (current.state !== "ready") throw new Error("Missing ready thread");
    return current.data.messages.map((m) => m.id);
  };
  expect(read()).toEqual(Array.from({ length: 43 }, (_, i) => id(i + 1)));
  total = 44;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(901);
  });
  expect(read().at(-1)).toBe(id(44));
  expect(read()).toEqual(Array.from({ length: 44 }, (_, i) => id(i + 1)));
});

it("B002 / slower history query cannot overwrite a newer completed turn", async () => {
  vi.useFakeTimers();
  let finish: (p: QueryResponse) => void = () => {};
  let round = 0;
  const pending = new Promise<QueryResponse>((resolve) => {
    finish = resolve;
  });
  const transport = new FixtureTransport({
    queries: {
      GetConversation: ({ payload }) => {
        if (payload.opaque_cursor !== "tail") return pending;
        round++;
        return page(round === 1 ? 43 : 44, null, round === 1);
      },
    },
  });
  const h = renderHook(() => useChatThread(transport, project, thread, 0));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  let history: Promise<boolean> | undefined;
  act(() => {
    history = h.result.current.loadOlderPages();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(901);
  });
  const revision = () => {
    const r = h.result.current.reading;
    return r.state === "ready" ? r.data.conversation.revision : 0;
  };
  expect(revision()).toBe(45);
  await act(async () => {
    finish(page(43, 3));
    await history;
  });
  expect(revision()).toBe(45);
});

async function renderThread(total: number) {
  const transport = transportFor(total);
  render(
    <ChatSpace
      transport={transport}
      projectId={project}
      operatorUid={7}
      onConfigureModel={vi.fn()}
    />,
  );
  await screen.findByText("note n°" + String(total) + " !");
  const download = vi.spyOn(markdown, "downloadMarkdownFile").mockReturnValue(true);
  fireEvent.click(screen.getByTestId("chat-export-markdown"));
  await waitFor(() => {
    expect(download).toHaveBeenCalledOnce();
  });
  return required(download.mock.calls[0])[1];
}
it.each([40, 41, 81])(
  "B003 / DAM receives all %i transcript messages, like the Markdown export",
  async (total) => {
    const exported = await renderThread(total);
    const numberOfNotes = (s: string) => s.match(/note n°\d+ !/gu)?.length;
    expect(numberOfNotes(exported)).toBe(total);
    let uploaded = "";
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      await Promise.resolve();
      if (
        (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).endsWith(
          "/PublishArtifactToDam",
        )
      ) {
        uploaded = (
          JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            content_markdown: string;
          }
        ).content_markdown;
      }
      return Response.json({
        status: "published",
        title: "Sources",
        asset_id: "doc",
        dam_workspace_id: "finance",
      });
    });
    fireEvent.click(screen.getByTestId("chat-publish-dam-btn"));
    await waitFor(() => {
      expect(uploaded).toContain("note n°" + String(total) + " !");
    });
    expect(numberOfNotes(uploaded)).toBe(total);
  },
);
it("B004 / the exported transcript retains the exact versioned reference shown on screen", async () => {
  const text = await renderThread(2);
  expect(screen.getByText("outil_facture").parentNode?.textContent).toContain("17");
  expect(text).toContain("outil_facture");
  expect(text).toContain("17");
});

const draft = {
  projectId: project,
  conversationId: thread,
  revision: 2,
  body: "Reprendre la facture",
  attachments: [],
};
function receipt(input: GuiCommandInput, state: CommandReceipt["state"]): CommandReceipt {
  return {
    command_id: input.command_id,
    aggregate_id: thread,
    receipt_id: id(223),
    new_revision: 3,
    accepted_at: "2027-01-01T10:00:00Z",
    event_cursor: { stream_id: id(215), sequence: 4 },
    state,
    operation_id: null,
    ...(state === "completed" ? { result_ref: "message:" + id(225) } : {}),
  };
}
it.each(["completed", "blocked", "rejected"] as const)(
  "B005 / lost acknowledgement then current %s leads to the same result as a direct receipt",
  async (state) => {
    let sent: GuiCommandInput | undefined;
    const cases = [];
    for (const lost of [false, true]) {
      const bus = new FixtureTransport({
        commands: {
          SendHumanMessage: (input) => {
            sent = input;
            if (lost)
              throw Object.assign(new Error("OutcomeUnknown"), {
                code: "OutcomeUnknown",
                retry_class: "after_reconciliation",
              });
            return receipt(input, state);
          },
        },
        queries: {
          GetCommandReceipt: ({ payload }) => {
            expect(payload.command_id).toBe(sent?.command_id);
            return {
              request_id: id(229),
              result: {
                lineage_status: "current",
                authority_generation: id(230),
                provenance_ref: null,
                receipt: receipt(required(sent), state),
              },
            };
          },
        },
      });
      const onCommit = vi.fn();
      const h = renderHook(() => useChatSend(bus, onCommit, vi.fn()));
      await act(async () => {
        await Promise.resolve();
        h.result.current.submit(draft);
        h.result.current.submit(draft);
      });
      if (lost) {
        expect(h.result.current.state.kind).toBe("unknown");
        await act(async () => {
          await h.result.current.verify();
        });
      }
      expect(bus.commands("SendHumanMessage")).toHaveLength(1);
      cases.push([
        h.result.current.state.kind,
        h.result.current.locked,
        onCommit.mock.calls.length,
      ]);
      h.unmount();
    }
    expect(cases[0]).toEqual(
      state === "completed" ? ["committed", false, 1] : ["refused", false, 0],
    );
    expect(cases[1]).toEqual(cases[0]);
  },
);

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing required test fixture value");
  return value;
}

it("B027 / failure to create a download URL gives an actionable export error", async () => {
  const bus = transportFor(2);
  render(
    <ChatSpace transport={bus} projectId={project} operatorUid={7} onConfigureModel={vi.fn()} />,
  );
  await screen.findByText("note n°2 !");
  const download = vi.spyOn(markdown, "downloadMarkdownFile");
  const original = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => {
      throw new Error("Cannot allocate file URL");
    },
  });
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("chat-export-markdown"));
      await Promise.resolve();
    });
    expect(download).toHaveReturnedWith(false);
    expect(screen.queryByTestId("chat-export-error")).not.toBeNull();
  } finally {
    if (original) Object.defineProperty(URL, "createObjectURL", original);
    else Reflect.deleteProperty(URL, "createObjectURL");
  }
});
