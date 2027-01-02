// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalPanel } from "../components/TerminalPanel";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, TerminalProjection } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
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
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

const emulator = vi.hoisted(() => {
  const wheel: (ev: WheelEvent) => boolean = () => true;
  return {
    scroll: vi.fn(),
    write: vi.fn(),
    dispose: vi.fn(),
    reset: vi.fn(),
    offline: false,
    wheel,
  };
});
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 64;
    rows = 10;
    textarea = document.createElement("textarea");
    element = document.createElement("div");
    buffer = {
      active: {
        viewportY: 40,
        baseY: 40,
        length: 50,
        getLine: (n: number) => (n < 50 ? { isWrapped: false } : undefined),
      },
    };
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.options = opts;
    }
    open(host: HTMLElement) {
      if (emulator.offline) throw new Error("Émulateur absent");
      const view = document.createElement("div");
      view.className = "xterm-viewport";
      Object.defineProperty(view, "clientHeight", { value: 200 });
      this.element.append(view, this.textarea);
      host.append(this.element);
    }
    attachCustomWheelEventHandler(cb: (ev: WheelEvent) => boolean) {
      emulator.wheel = cb;
    }
    write(text: string, done?: () => void) {
      emulator.write(text);
      done?.();
    }
    onRender(cb: () => void) {
      cb();
      return { dispose: vi.fn() };
    }
    onScroll() {
      return { dispose: vi.fn() };
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    scrollToLine(line: number) {
      this.buffer.active.viewportY = Math.max(0, Math.min(40, line));
      emulator.scroll(this.buffer.active.viewportY);
    }
    scrollLines(delta: number) {
      this.scrollToLine(this.buffer.active.viewportY + delta);
    }
    scrollPages(pages: number) {
      this.scrollLines(pages * this.rows);
    }
    scrollToTop() {
      this.scrollToLine(0);
    }
    scrollToBottom() {
      this.scrollToLine(40);
    }
    reset = emulator.reset;
    dispose = emulator.dispose;
  },
}));
const input = "terminals-pty-input",
  submit = "terminal-btn-envoyer-au-terminal",
  form = "terminal-form-item-l961",
  region = "xterm-container",
  mirror = "terminal-disclosure-sortie-en-texte";
const unit = (n = 1): TerminalProjection => ({
  processRunUuid: id(40 + n),
  terminalId: id(50 + n),
  projectId: project,
  worktree: "Atelier",
  leaseId: id(60 + n),
  fence: 3,
  controlRevision: 7,
  nextInputSeq: n === 1 ? 9 : 1,
  attached: true,
  initialLines: ["Lot reçu", "Courriel échantillon"],
});
function mount({
  failure = "",
  initial = unit(),
  offline = false,
}: { failure?: string; initial?: TerminalProjection; offline?: boolean } = {}) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  emulator.offline = offline;
  emulator.scroll.mockClear();
  emulator.write.mockClear();
  emulator.reset.mockClear();
  emulator.dispose.mockClear();
  const bus = new FixtureTransport({
    commands: {
      SendTerminalInput: (c) =>
        failure === "reject"
          ? { ...ack(c), state: "rejected" }
          : failure === "error"
            ? fail()
            : ack(c),
    },
  });
  const sent = vi.fn(),
    open = vi.fn();
  function Panel({ row, k }: { row: TerminalProjection | null; k: string }) {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...runtime, openTerminalActivity: open }}>
        <TerminalPanel terminal={row} historyKey={k} transport={bus} onInputSent={sent} showInput />
      </RuntimeContext.Provider>
    );
  }
  const view = render(<Panel row={initial} k="current" />);
  return {
    bus,
    sent,
    open,
    update: (row: TerminalProjection | null, k = "current") => {
      view.rerender(<Panel row={row} k={k} />);
    },
    unmount: view.unmount,
  };
}
it("TP01 [81] Les six touches de lecture changent la position du tampon, sans détourner les raccourcis", () => {
  const { bus } = mount();
  const host = el(region);
  expect(host).toBeVisible();
  fireEvent.pointerDown(host);
  fireEvent.pointerUp(host);
  fireEvent.pointerCancel(host);
  for (const [key, y] of [
    ["ArrowUp", 39],
    ["PageUp", 29],
    ["ArrowDown", 30],
    ["Home", 0],
    ["PageDown", 10],
    ["End", 40],
  ] as const) {
    expect(fireEvent.keyDown(host, { key })).toBe(false);
    expect(emulator.scroll).toHaveBeenLastCalledWith(y);
    expect(host.dataset.terminalViewportY).toBe(String(y));
  }
  expect(fireEvent.keyDown(host, { key: "ArrowDown" })).toBe(true);
  emulator.scroll.mockClear();
  for (const params of [
    { key: "ArrowUp", ctrlKey: true },
    { key: "Home", altKey: true },
    { key: "End", metaKey: true },
    { key: "Enter" },
  ])
    expect(fireEvent.keyDown(host, params)).toBe(true);
  expect(emulator.scroll).not.toHaveBeenCalled();
  expect(bus.commands("SendTerminalInput")).toHaveLength(0);
});
it("TP02 [82] Le miroir texte, le changement de page et la sortie incrémentale gardent les bonnes lignes", async () => {
  const { update, unmount } = mount();
  await click(mirror);
  const details = must(el(mirror).closest("details"));
  expect(details.open).toBe(true);
  expect(details.querySelector("pre")).toHaveTextContent("Courriel échantillon");
  expect(emulator.write).toHaveBeenCalledWith("Lot reçu\r\nCourriel échantillon");
  update({ ...unit(), initialLines: [...unit().initialLines, "Troisième"] });
  expect(emulator.write).toHaveBeenLastCalledWith("\r\nTroisième");
  update({ ...unit(), initialLines: ["Ancienne page"] }, "previous");
  expect(emulator.reset).toHaveBeenCalledOnce();
  expect(details.querySelector("pre")).toHaveTextContent("Ancienne page");
  expect(details.querySelector("pre")).not.toHaveTextContent("Troisième");
  await click(mirror);
  expect(details.open).toBe(false);
  unmount();
  expect(emulator.dispose).toHaveBeenCalledOnce();
});
it("TP03 [83,84,85] Deux entrées synthétiques, une seule requête UTF-8 par geste avec séquence et écho", async () => {
  const { bus, sent } = mount();
  type(input, "   ");
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(el(form));
  expect(bus.commands("SendTerminalInput")).toHaveLength(0);
  type(input, "  été  ");
  expect(el(input)).toHaveValue("  été  ");
  await click(submit);
  await settle();
  expect(bus.commands("SendTerminalInput")[0]?.request).toMatchObject({
    aggregate_id: id(51),
    project_id: project,
    expected_revision: 7,
    payload: {
      terminal_id: id(51),
      process_run_uuid: id(41),
      input_seq: 9,
      payload_bytes: Array.from(new TextEncoder().encode("été\n")),
    },
  });
  expect(el(input)).toHaveValue("");
  type(input, "Suite");
  fireEvent.submit(el(form));
  await settle();
  expect(bus.commands("SendTerminalInput").map((x) => x.request.payload.input_seq)).toEqual([
    9, 10,
  ]);
  expect(sent).toHaveBeenCalledTimes(2);
  await click(mirror);
  expect(el(mirror).parentElement).toHaveTextContent("> été > Suite");
});
it("TP04 [86] Sans cible locale le raccourci route vers Activité sans envoyer d’entrée", async () => {
  const { bus, open } = mount({ initial: { ...unit(), projectId: null } });
  expect(has(input)).toBeNull();
  await click("terminal-btn-ouvrir-dans-activite-et-term");
  expect(open).toHaveBeenCalledOnce();
  expect(bus.commands("SendTerminalInput")).toHaveLength(0);
});
it("TP05 [] Un refus garde le texte, restaure le foyer et ne produit pas d’écho", async () => {
  const { sent } = mount({ failure: "reject" });
  type(input, "Brouillon");
  await click(submit);
  await settle();
  expect(sent).not.toHaveBeenCalled();
  expect(el(input)).toHaveValue("Brouillon");
  expect(el(input)).toHaveFocus();
  expect(el(mirror).parentElement).not.toHaveTextContent("> Brouillon");
});
it("TP06 [] Après panne le miroir reste utilisable même si l’émulateur échoue", async () => {
  const { sent } = mount({ failure: "error", offline: true });
  expect(el("terminal-emulator-fallback-notice")).toBeVisible();
  expect(el(mirror).closest("details")?.open).toBe(true);
  type(input, "Paragraphe");
  await click(submit);
  await settle();
  expect(sent).not.toHaveBeenCalled();
  expect(el(input)).toHaveValue("Paragraphe");
  expect(el(input)).toHaveFocus();
});
it("TP07 [] Le retour différé conserve les nouvelles frappes et empêche le double envoi", async () => {
  const { bus } = mount();
  bus.hold("SendTerminalInput");
  type(input, "Lot A");
  await click(submit);
  type(input, "Lot B");
  fireEvent.submit(el(form));
  expect(bus.commands("SendTerminalInput")).toHaveLength(1);
  await act(() => bus.release("SendTerminalInput"));
  expect(el(input)).toHaveValue("Lot B");
  expect(el(submit)).toBeEnabled();
});
it("TP08 [] Changer de session à réponse reçue remet la séquence à la valeur de la nouvelle session", async () => {
  const { bus, update } = mount();
  type(input, "Lot A");
  await click(submit);
  await settle();
  update(unit(2));
  type(input, "Lot B");
  await click(submit);
  await settle();
  expect(bus.commands("SendTerminalInput").map((x) => x.request.payload.input_seq)).toEqual([9, 1]);
});
it("TP09 [] Une réponse tardive de A ne doit pas avancer la séquence d’entrée de B", async () => {
  const { bus, update } = mount();
  bus.hold("SendTerminalInput");
  type(input, "Lot A");
  await click(submit);
  update(unit(2));
  type(input, "Lot B");
  await act(() => bus.release("SendTerminalInput"));
  expect(el(input)).toHaveValue("Lot B");
  expect(el(mirror).parentElement).not.toHaveTextContent("> Lot A");
  await click(submit);
  await settle();
  expect(bus.commands("SendTerminalInput")[1]?.request).toMatchObject({
    aggregate_id: id(52),
    payload: { input_seq: 1 },
  });
});
it("TP10 [] Le défilement tactile et la molette parcourent la sortie et respectent les limites", () => {
  mount();
  const host = el(region);
  emulator.scroll.mockClear();
  const wheel = (deltaY: number, deltaMode: number, ctrlKey = false) =>
    new WheelEvent("wheel", { deltaY, deltaMode, ctrlKey, cancelable: true });
  expect(emulator.wheel(wheel(-1, 1, true))).toBe(true);
  expect(emulator.wheel(wheel(0, 1))).toBe(true);
  expect(emulator.wheel(wheel(1, 1))).toBe(false);
  expect(emulator.scroll).not.toHaveBeenCalled();
  const e = wheel(-1, 2);
  expect(emulator.wheel(e)).toBe(false);
  expect(e.defaultPrevented).toBe(true);
  expect(emulator.scroll).toHaveBeenLastCalledWith(30);
  emulator.wheel(wheel(-0.5, 1));
  emulator.wheel(wheel(-0.5, 1));
  expect(emulator.scroll).toHaveBeenLastCalledWith(29);
  fireEvent.touchStart(host, { touches: [{ clientY: 20 }] });
  fireEvent.touchMove(host, { touches: [{ clientY: 100 }] });
  expect(Number(host.dataset.terminalViewportY)).toBeLessThan(29);
  fireEvent.touchEnd(host);
  const previous = emulator.scroll.mock.calls.length;
  fireEvent.touchMove(host, { touches: [{ clientY: 20 }] });
  expect(emulator.scroll).toHaveBeenCalledTimes(previous);
});
