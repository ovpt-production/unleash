// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { decodeTerminalLog } from "../spaces/terminals/terminalReads";

const uid = (n: number) => "20000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = uid(1),
  terminal = uid(2),
  run = uid(3),
  lease = uid(4);
const query = (result: unknown) => ({ result, request_id: uid(5), watermark: null });
const ack = (
  cmd: GuiCommandInput,
  state: CommandReceipt["state"] = "accepted",
): CommandReceipt => ({
  command_id: cmd.command_id,
  aggregate_id: cmd.aggregate_id,
  receipt_id: uid(6),
  operation_id: null,
  new_revision: 5,
  event_cursor: { stream_id: uid(8), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
  state,
  result_ref: "terminal-input:" + uid(7),
});
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/activity");
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function session(mode: "ready" | "expired" | "retry" | "lost" | "viewer") {
  let seq = 8;
  let sent: GuiCommandInput | undefined;
  let acquired = false;
  const bus = new FixtureTransport({
    queries: {
      ListProjects: query([{ project_id: project, name: "Journal", revision: 4 }]),
      ListProcesses: () =>
        query({
          items: [
            {
              terminal_id: terminal,
              process_run_uuid: run,
              cwd_canonical: "/test",
              state: "live",
              revision: 4,
              control_revision: acquired ? 5 : 4,
              resource_fence: acquired ? 8 : 7,
              next_input_seq: seq,
              lease_id: mode === "expired" && !acquired ? null : lease,
            },
          ],
        }),
      InspectRecovery: query({ items: [] }),
      ReadTerminalLog: query({ text: "Sortie témoin" }),
      GetCommandReceipt: () =>
        query({
          lineage_status: "current",
          authority_generation: uid(9),
          provenance_ref: null,
          receipt: ack(required(sent)),
        }),
    },
    commands: {
      AcquireTerminal: (cmd) => {
        acquired = true;
        return { ...ack(cmd), result_ref: "terminal-control:" + uid(10) };
      },
      SendTerminalInput: (cmd) => {
        const first = !sent;
        sent = cmd;
        if (first && mode === "retry")
          throw Object.assign(new Error("ResourceBusy"), {
            code: "ResourceBusy",
            retry_class: "after_backoff",
          });
        seq++;
        if (first && mode === "lost")
          throw Object.assign(new Error("OutcomeUnknown"), {
            code: "OutcomeUnknown",
            retry_class: "after_reconciliation",
          });
        return ack(cmd);
      },
    },
  });
  const runtime = renderHook(useRuntimeContext).result.current;
  render(
    <RuntimeContext.Provider
      value={{
        ...runtime,
        remoteSession: {
          auth_mode: "oidc",
          authenticated: true,
          actor_label: null,
          csrf_token: null,
          read_only: mode === "viewer",
          remote_mode: true,
          secure_context_required_for_clipboard: false,
          unauthenticated_remote_warning: false,
          capabilities: { secret_write_only: false, remote_oauth: false },
        },
      }}
    >
      <TerminalsSpace transport={bus} selectedTerminalId={terminal} />
    </RuntimeContext.Provider>,
  );
  const input = await screen.findByTestId("terminals-pty-input");
  await waitFor(() => {
    expect(bus.queries("ReadTerminalLog").length).toBeGreaterThan(0);
  });
  const send = screen.getByTestId("terminals-btn-envoyer-au-terminal");
  const submit = async (text: string) => {
    fireEvent.change(input, { target: { value: text } });
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(send);
    });
  };
  return { bus, input, send, submit };
}

it("V1-015 / actual auto-acquisition must await the refreshed lease before sending UTF-8 bytes", async () => {
  const { bus, submit } = await session("expired");
  await submit("résumé");
  expect(bus.commands("AcquireTerminal")).toHaveLength(1);
  await waitFor(() => {
    expect(bus.commands("SendTerminalInput")).toHaveLength(1);
  });
  expect(bus.commands("SendTerminalInput")[0]?.request.payload).toMatchObject({
    lease_id: lease,
    fence: 8,
    input_seq: 8,
    payload_bytes: [...new TextEncoder().encode("résumé\n")],
  });
});

it.each(["ready", "lost", "retry"] as const)(
  "B011 / accepted input clears the submitted draft exactly once (%s)",
  async (mode) => {
    const { bus, input, submit, send } = await session(mode);
    await submit("résumé");
    if (mode !== "ready") {
      expect(input).toHaveValue("résumé");
      expect(send).toBeDisabled();
      const action =
        mode === "retry"
          ? "shared-btn-reessayer-la-meme-demande-en"
          : "shared-btn-reessayer-l-inspection-du-re";
      fireEvent.click(await screen.findByTestId(action));
    }
    await waitFor(() => {
      expect(input).toBeEnabled();
    });
    const attempts = bus.commands("SendTerminalInput");
    expect(attempts).toHaveLength(mode === "retry" ? 2 : 1);
    if (mode === "retry")
      expect(required(attempts[1]).request).toEqual(required(attempts[0]).request);
    if (mode === "lost")
      expect(bus.queries("GetCommandReceipt")[0]?.request.payload.command_id).toBe(
        attempts[0]?.request.command_id,
      );
    expect.soft(input).toHaveValue("");
    expect.soft(send).toBeDisabled();
    const priorCount = attempts.length;
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(send);
    });
    expect(bus.commands("SendTerminalInput")).toHaveLength(priorCount);
    await submit("suivant");
    expect(bus.commands("SendTerminalInput").at(-1)?.request.payload.input_seq).toBe(9);
  },
);

it("control / read-only session can inspect output but cannot send or take control", async () => {
  const { bus, input, send } = await session("viewer");
  expect(input).toBeDisabled();
  expect(send).toBeDisabled();
  fireEvent.click(send);
  expect(bus.commands("AcquireTerminal")).toHaveLength(0);
  expect(bus.commands("SendTerminalInput")).toHaveLength(0);
});

it.each(["é", "🚀"])(
  "B012 / complete UTF-8 split between segments decodes identically to a single segment (%s)",
  (glyph) => {
    const bytes = [...new TextEncoder().encode(glyph)];
    const read = (parts: number[][]) =>
      decodeTerminalLog({ log: { segments: parts.map((bytes) => ({ bytes })) } }).lines.join("");
    expect(read([bytes])).toBe(glyph);
    expect(read([bytes.slice(0, 1), bytes.slice(1)])).toBe(glyph);
  },
);

it("B013 / an actual 4096-byte page break cannot silently change text when pages are concatenated", () => {
  const text = "x".repeat(4095) + "🚀" + " fin";
  const bytes = new TextEncoder().encode(text);
  // terminal_service.rs uses String::from_utf8_lossy separately on each byte page.
  const read = (p: Uint8Array, start: number) =>
    decodeTerminalLog({
      text: new TextDecoder().decode(p),
      log: {
        segments: [{ bytes: [...p], start_offset: start, end_offset: start + p.length }],
        volatile_head_offset: bytes.length,
      },
    });
  const first = read(bytes.slice(0, 4096), 0),
    second = read(bytes.slice(4096), 4096);
  expect(first.nextOffset).toBe(4096);
  expect(second.nextOffset).toBeNull();
  expect([...first.lines, ...second.lines].join("").slice(4095)).toBe("🚀 fin");
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing required test fixture value");
  return value;
}
