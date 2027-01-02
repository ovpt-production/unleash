// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = (n: number) => "88000001-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-02T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
const el = (s: string) => screen.getByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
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

import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { I18nProvider, resetLocaleForTests } from "../i18n";
afterEach(() => {
  cleanup();
  resetLocaleForTests();
});
const unit = (n = 1, seq = 1) => ({
  terminal_id: id(20 + n),
  process_run_uuid: id(40 + n),
  lease_id: id(50 + n),
  resource_fence: 7,
  action_id: id(30 + n),
  state: "live",
  revision: 9,
  control_revision: 3,
  next_input_seq: seq,
  cwd_canonical: n === 1 ? "/atelier/Papier" : "/atelier/Carton",
});
const refresh = "terminals-btn-actualiser-les-sessions-2",
  historyBtn = "terminals-disclosure-historique-du-terminal",
  log = "terminal-continuous-log",
  next = "terminals-btn-page-suivante";
async function mount(cfg: FixtureConfig = {}, language = "fr") {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Atelier", revision: 4 }]),
      ListProcesses: q({ items: [unit(1, 8), unit(2)] }),
      InspectRecovery: q({ items: [] }),
      ReadTerminalLog: q({ text: "Sortie du lot" }),
      ...cfg.queries,
    },
    commands: { SendTerminalInput: ack, AcquireTerminal: ack, ...cfg.commands },
  });
  render(
    <I18nProvider initialLocale={language}>
      <TerminalsSpace transport={bus} />
    </I18nProvider>,
  );
  await settle();
  return bus;
}
import { decodeTerminalLog } from "../spaces/terminals/terminalReads";
const bytes = (text: string) => Array.from(new TextEncoder().encode(text));
const fragment = (terminal_id: string, start: number, source: number[], last: boolean) => ({
  terminal_id,
  offset: start,
  text: new TextDecoder().decode(new Uint8Array(source)),
  log: {
    volatile_head_offset: start + source.length + (last ? 0 : 8),
    segments: [{ start_offset: start, end_offset: start + source.length, bytes: source }],
  },
});
const tail = (t: string, start: number, data: number[]) =>
  decodeTerminalLog(fragment(t, start, data, true)).lines.join("\n");
const first = (t: string, start: number, data: number[]) =>
  decodeTerminalLog(fragment(t, start - data.length, data, false)).lines.join("\n");
const terminalA = id(21),
  terminalB = id(22);
it("FU01 Tous les points de coupure des caractères à deux, trois et quatre octets sont conservés entre segments", () => {
  for (const character of ["é", "€", "📎", "筆", "œ", "éà", "🧑‍💻"]) {
    const data = bytes(character);
    for (let n = 1; n < data.length; n++) {
      const result = decodeTerminalLog({
        log: { segments: [{ bytes: data.slice(0, n) }, { bytes: [] }, { bytes: data.slice(n) }] },
      });
      expect(result.lines).toEqual([character]);
      expect(result.nextOffset).toBeNull();
    }
  }
});
it("FU02 Toutes les jonctions de pages successives préservent les caractères multioctets", () => {
  let cursor = 7000;
  for (const glyph of ["é", "日", "📎", "€", "é"]) {
    const data = bytes(glyph);
    for (let i = 1; i < data.length; i++) {
      cursor += 51;
      const a = first(terminalA, cursor, [65, ...data.slice(0, i)]),
        b = tail(terminalA, cursor, [...data.slice(i), 66]);
      expect(a + b).toBe("A" + glyph + "B");
    }
  }
});
it("FU03 Deux sessions à des positions différentes conservent chacune leur caractère", () => {
  const a = first(terminalA, 3000, [65, 195]),
    b = first(terminalB, 3100, [66, 226]);
  expect(a + tail(terminalA, 3000, [169])).toBe("Aé");
  expect(b + tail(terminalB, 3100, [130, 172])).toBe("B€");
});
it("FU04 Deux sessions entrelacées à la même position doivent rendre leurs caractères séparément", () => {
  const a = first(terminalA, 4096, [65, 195]),
    b = first(terminalB, 4096, [66, 226]);
  const rightA = tail(terminalA, 4096, [169]),
    rightB = tail(terminalB, 4096, [130, 172]);
  expect([a + rightA, b + rightB]).toEqual(["Aé", "B€"]);
});
it("FU05 Une page relue deux fois doit produire le même texte après une coupure interne au caractère", () => {
  const start = 8192;
  const a = first(terminalA, start, [65, 240, 159]);
  const nextBytes = [147, 142, 66];
  const page = fragment(terminalA, start, nextBytes, true);
  const right = decodeTerminalLog(page).lines.join("");
  expect(a + right).toBe("A📎B");
  expect(decodeTerminalLog(page).lines.join("")).toBe(right);
});
it("FU06 Une suite de pages d’un octet peut reconstituer un caractère de quatre octets", () => {
  const text = "📎";
  const result = bytes(text)
    .map((octet, i) =>
      decodeTerminalLog(fragment(terminalA, 9200 + i, [octet], i === 3)).lines.join(""),
    )
    .join("");
  expect(result).toBe(text);
});
it("FU07 Deux lectures entières identiques restent stables", () => {
  const page = fragment(terminalA, 10000, bytes("Lot déjà reçu"), true);
  expect(decodeTerminalLog(page).lines).toEqual(["Lot déjà reçu"]);
  expect(decodeTerminalLog(page).lines).toEqual(["Lot déjà reçu"]);
});
it("FU08 Des octets vides ne doivent pas faire disparaître le texte de repli fourni par la projection", () => {
  const common = { text: "Lot d’essai", log: { segments: [{ start_offset: 0, end_offset: 12 }] } };
  expect(decodeTerminalLog(common).lines).toEqual(["Lot d’essai"]);
  expect(
    decodeTerminalLog({
      ...common,
      log: { segments: [{ start_offset: 0, end_offset: 12, bytes: [] }] },
    }).lines,
  ).toEqual(["Lot d’essai"]);
});
it("FU09 Des fragments discontinus ne doivent pas former artificiellement un caractère valide au travers du trou", () => {
  const input = {
    log: {
      segments: [
        { start_offset: 0, end_offset: 2, bytes: [65, 195] },
        { start_offset: 5, end_offset: 7, bytes: [169, 66] },
      ],
    },
  };
  expect(decodeTerminalLog(input).lines.join("")).not.toBe("AéB");
});
it("FU10 La pagination du journal lit le bon octet, actualiser la même page préserve son premier caractère", async () => {
  const split = 4096;
  const bus = await mount({
    queries: {
      ListProcesses: q({ items: [{ ...unit(), state: "exited" }] }),
      ReadTerminalLog: ({ payload }) => {
        const start = Number(payload.after_offset);
        return q({
          terminal_id: terminalA,
          offset: start,
          log: {
            segments:
              start === 0
                ? [
                    {
                      start_offset: 0,
                      end_offset: split,
                      bytes: [...Array<number>(split - 1).fill(65), 195],
                    },
                  ]
                : [{ start_offset: split, end_offset: split + 3, bytes: [169, 116, 101] }],
          },
        });
      },
    },
  });
  await click(historyBtn);
  expect(el(log).textContent.length).toBe(split - 1);
  await click(next);
  expect(el(log)).toHaveTextContent("éte");
  await click(refresh);
  expect(bus.queries("ReadTerminalLog").map((x) => x.request.payload.after_offset)).toEqual([
    0,
    split,
    split,
  ]);
  expect(el(log)).toHaveTextContent("éte");
});
it("FU11 Les formats texte, tableau et segments sans octets restent distingués de la réponse sans projection", () => {
  expect(decodeTerminalLog({ text: "A\nB" }).lines).toEqual(["A", "B"]);
  expect(decodeTerminalLog({ lines: ["A", 12] }).lines).toEqual(["A", "12"]);
  expect(decodeTerminalLog({ log: { segments: [] } }).lines).toEqual([]);
  expect(() => decodeTerminalLog({})).toThrow();
});
it("FU12 Une page complète en octets corrige une chaîne de transport déjà dégradée", () => {
  const result = decodeTerminalLog({
    text: "Lot �té",
    log: { segments: [null, { bytes: bytes("Lot été") }, { start_offset: 0 }] },
  });
  expect(result.lines).toEqual(["Lot été"]);
});
it("FU13 La séparation en trois pages conserve les deux caractères successifs traversant chacun une frontière", () => {
  const a = first(terminalA, 13000, [65, 195]);
  const b = decodeTerminalLog(fragment(terminalA, 13000, [169, 66, 226], false)).lines.join("");
  const c = tail(terminalA, 13003, [130, 172, 67]);
  expect(a + b + c).toBe("AéB€C");
});
