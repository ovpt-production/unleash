// SPDX-License-Identifier: Apache-2.0
// M338 F. Rendu local. Seules les commandes du transport de test sont observées.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
const edit = async (s: string, v: string) => {
  await act(async () => {
    fireEvent.change(el(s), { target: { value: v } });
    await Promise.resolve();
  });
};
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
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
const editor = "terminals-pty-input",
  submit = "terminals-btn-envoyer-au-terminal",
  refresh = "terminals-btn-actualiser-les-sessions-2",
  session = "terminals-field-session";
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

const text = (command: GuiCommandInput) =>
  new TextDecoder().decode(new Uint8Array(command.payload.payload_bytes as number[]));
const requests = (bus: FixtureTransport) => bus.commands("SendTerminalInput").map((x) => x.request);
async function write(value: string) {
  await edit(editor, value);
  expect(el(editor)).toHaveValue(value);
  await click(submit);
  await settle();
}
async function select(n: 1 | 2) {
  await pick(session, n === 1 ? /Papier/ : /Carton/);
  expect(el(session + "-input")).toHaveValue(n === 1 ? "Papier" : "Carton");
}
it("FA01 Deux listes de saisies ont chacune leur séquence lorsque les reçus arrivent avant la navigation", async () => {
  const bus = await mount();
  await write("Texte de Papier");
  await select(2);
  await write("Texte de Carton");
  await select(1);
  await write("Deuxième Papier");
  expect(requests(bus).map((c) => [c.aggregate_id, c.payload.input_seq])).toEqual([
    [id(21), 8],
    [id(22), 1],
    [id(21), 9],
  ]);
});
it("FA02 Un reçu différé de Papier ne doit pas avancer la première séquence de Carton", async () => {
  const bus = await mount();
  bus.hold("SendTerminalInput");
  await write("Lot Papier");
  expect(requests(bus)).toHaveLength(1);
  await select(2);
  await act(() => bus.release("SendTerminalInput"));
  await write("Lot Carton");
  expect(requests(bus)[1]?.aggregate_id).toBe(id(22));
  expect(requests(bus)[1]?.payload.input_seq).toBe(1);
});
it("FA03 Un reçu différé ne doit pas effacer un brouillon homonyme sur l’autre terminal", async () => {
  const bus = await mount();
  await select(2);
  await edit(editor, "Relecture");
  await select(1);
  bus.hold("SendTerminalInput");
  await write("Relecture");
  await select(2);
  expect(el(editor)).toHaveValue("Relecture");
  await act(() => bus.release("SendTerminalInput"));
  expect(requests(bus)).toHaveLength(1);
  expect(requests(bus)[0]?.aggregate_id).toBe(id(21));
  expect(el(editor)).toHaveValue("Relecture");
});
it("FA04 Un brouillon distinct reste disponible lorsque la réponse différée d’un autre terminal arrive", async () => {
  const bus = await mount();
  await select(2);
  await edit(editor, "Texte Carton");
  await select(1);
  bus.hold("SendTerminalInput");
  await write("Lot Papier");
  await select(2);
  await act(() => bus.release("SendTerminalInput"));
  expect(el(editor)).toHaveValue("Texte Carton");
  await select(1);
  expect(el(editor)).toHaveValue("");
});
it("FA05 Pendant la soumission la seconde validation ne double pas la demande", async () => {
  const bus = await mount();
  bus.hold("SendTerminalInput");
  await write("Lot unique");
  expect(el(submit)).toBeDisabled();
  await act(async () => {
    fireEvent.submit(el("terminals-form-item-l1512"));
    await Promise.resolve();
  });
  expect(requests(bus)).toHaveLength(1);
  await act(() => bus.release("SendTerminalInput"));
  expect(el(editor)).toHaveValue("");
  expect(el(submit)).toBeDisabled();
});
it("FA06 Le refus d’une saisie conserve sa valeur et sa séquence au nouvel essai", async () => {
  let n = 0;
  const bus = await mount({
    commands: { SendTerminalInput: (c) => (n++ === 0 ? { ...ack(c), state: "rejected" } : ack(c)) },
  });
  await write("Bordereau");
  expect(el(editor)).toHaveValue("Bordereau");
  await click(submit);
  expect(el(editor)).toHaveValue("");
  expect(requests(bus).map((c) => c.payload.input_seq)).toEqual([8, 8]);
});
async function later() {
  let ready = false;
  const bus = await mount({
    queries: {
      ListProcesses: () =>
        q({
          items: [
            ready
              ? { ...unit(1, 8), resource_fence: 8, control_revision: 4 }
              : { ...unit(1, 8), lease_id: null },
            unit(2),
          ],
        }),
    },
  });
  return {
    bus,
    arrive: async () => {
      ready = true;
      await click(refresh);
      await settle();
    },
  };
}
it("FA07 Le texte transmis après la relecture différée porte bien la nouvelle séquence et la nouvelle révision", async () => {
  const { bus, arrive } = await later();
  await write("Leçon été");
  expect(bus.commands("AcquireTerminal")).toHaveLength(1);
  expect(requests(bus)).toHaveLength(0);
  await arrive();
  expect(requests(bus)).toHaveLength(1);
  expect(requests(bus)[0]).toMatchObject({
    aggregate_id: id(21),
    expected_revision: 4,
    payload: { input_seq: 8, fence: 8, process_run_uuid: id(41) },
  });
  expect(text(must(requests(bus)[0]))).toBe("Leçon été\n");
  expect(el(editor)).toHaveValue("");
});
it("FA08 Un brouillon réécrit pendant l’attente doit survivre au changement de version de cette même session", async () => {
  const { bus, arrive } = await later();
  await write("Premier texte");
  expect(requests(bus)).toHaveLength(0);
  await edit(editor, "Nouveau brouillon");
  expect(el(editor)).toHaveValue("Nouveau brouillon");
  await arrive();
  expect(requests(bus)).toHaveLength(1);
  expect(text(must(requests(bus)[0]))).toBe("Premier texte\n");
  expect(el(editor)).toHaveValue("Nouveau brouillon");
});
it("FA09 Un traitement automatique différé doit afficher que la saisie est toujours en attente avant un second geste", async () => {
  const { bus } = await later();
  await write("Premier texte");
  expect(bus.commands("AcquireTerminal")).toHaveLength(1);
  expect(requests(bus)).toHaveLength(0);
  expect(el(submit)).toBeDisabled();
});
it("FA10 Réactiver deux fois le bouton avant la relecture ne doit pas écraser la première saisie en attente", async () => {
  const { bus, arrive } = await later();
  await write("Premier texte");
  await edit(editor, "Deuxième texte");
  await act(async () => {
    fireEvent.click(el(submit));
    await Promise.resolve();
  });
  await arrive();
  expect(requests(bus).map(text)).toContain("Premier texte\n");
  expect(bus.commands("AcquireTerminal")).toHaveLength(1);
});
it("FA11 Aucun départ automatique vers une cible différente pendant le changement de session", async () => {
  const { bus, arrive } = await later();
  await write("Texte en file");
  await select(2);
  await arrive();
  expect(requests(bus)).toHaveLength(0);
  expect(el(editor)).toHaveValue("");
  await select(1);
  await settle();
  expect(requests(bus).every((c) => c.aggregate_id === id(21))).toBe(true);
  expect(requests(bus)).toHaveLength(1);
});
it("FA12 Aucune saisie après une première étape explicitement refusée", async () => {
  const bus = await mount({
    queries: { ListProcesses: q({ items: [{ ...unit(), lease_id: null }] }) },
    commands: { AcquireTerminal: (c) => ({ ...ack(c), state: "rejected" }) },
  });
  await write("Leçon locale");
  expect(bus.commands("AcquireTerminal")).toHaveLength(1);
  expect(requests(bus)).toHaveLength(0);
  expect(el(editor)).toHaveValue("Leçon locale");
});
it("FA13 Une version encore inférieure à la version attendue ne déclenche aucun envoi", async () => {
  let version = 3;
  let fresh = false;
  const bus = await mount({
    queries: {
      ListProcesses: () =>
        q({
          items: [{ ...unit(1, 2), lease_id: fresh ? id(51) : null, control_revision: version }],
        }),
    },
    commands: {
      AcquireTerminal: (c) => {
        fresh = true;
        return { ...ack(c), new_revision: 6 };
      },
    },
  });
  await write("Tirage");
  expect(requests(bus)).toHaveLength(0);
  version = 5;
  await click(refresh);
  expect(requests(bus)).toHaveLength(0);
  version = 6;
  await click(refresh);
  expect(requests(bus)[0]?.expected_revision).toBe(6);
  expect(requests(bus)).toHaveLength(1);
});
it("FA14 La relecture du même reçu ne doit pas doubler une saisie déjà acceptée", async () => {
  let sent: GuiCommandInput | undefined;
  const bus = await mount({
    queries: {
      GetCommandReceipt: () =>
        q({ lineage_status: "current", authority_generation: id(85), receipt: ack(must(sent)) }),
    },
    commands: {
      SendTerminalInput: (c) => {
        sent = c;
        throw Object.assign(new Error("Réponse coupée"), {
          code: "OutcomeUnknown",
          retry_class: "after_reconciliation",
        });
      },
    },
  });
  await write("Contrôle local");
  expect(el(submit)).toBeDisabled();
  await click("shared-btn-reessayer-l-inspection-du-re");
  await settle();
  expect(bus.queries("GetCommandReceipt")[0]?.request.payload.command_id).toBe(sent?.command_id);
  expect(el(editor)).toHaveValue("");
  expect(requests(bus)).toHaveLength(1);
  expect(el(submit)).toBeDisabled();
});
it("FA15 La reprise après désaccord temporaire conserve l’identifiant de la commande et la séquence", async () => {
  let n = 0;
  const bus = await mount({
    commands: {
      SendTerminalInput: (c) => {
        if (n++ === 0)
          throw Object.assign(new Error("Service occupé"), {
            code: "ResourceBusy",
            retry_class: "after_backoff",
          });
        return ack(c);
      },
    },
  });
  await write("Réception");
  await click("shared-btn-reessayer-la-meme-demande-en");
  await settle();
  const calls = requests(bus);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  expect(el(editor)).toHaveValue("");
  await write("Textes");
  expect(requests(bus).at(-1)?.payload.input_seq).toBe(9);
});

import {
  MAX_TERMINAL_INPUT_BYTES,
  buildSendTerminalInputCommand,
  measureTerminalInputBytes,
} from "../ipc/terminalInput";
import { TerminalPanel } from "../components/TerminalPanel";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const envelope = (inputText: string) =>
  buildSendTerminalInputCommand({
    projectId: project,
    terminalId: id(21),
    processRunUuid: id(41),
    leaseId: id(51),
    fence: 7,
    controlRevision: 3,
    inputSeq: 8,
    inputText,
  });
const limit = MAX_TERMINAL_INPUT_BYTES;
it("FA16 Le contrôle de taille inclut le retour à la ligne et respecte les octets UTF-8 à la frontière exacte", () => {
  expect(limit).toBe(65536);
  expect(measureTerminalInputBytes("    ")).toBe(0);
  for (const glyph of ["x", "é", "日", "📎"]) {
    const width = new TextEncoder().encode(glyph).length;
    const value = glyph.repeat(Math.floor((limit - 1) / width)) + "a".repeat((limit - 1) % width);
    const good = "  " + value + " ";
    expect(measureTerminalInputBytes(good)).toBe(limit);
    const command = envelope(good);
    expect(command?.payload.payload_bytes).toHaveLength(limit);
    expect((command?.payload.payload_bytes as number[]).at(-1)).toBe(10);
    expect(measureTerminalInputBytes(value + "b")).toBe(limit + 1);
    expect(envelope(value + "b") === null).toBe(true);
  }
});
it("FA17 Le terminal transmet à 65 536 octets et conserve la saisie dépassant la limite d’un octet", async () => {
  const bus = await mount();
  const at = "é".repeat(32767) + "a";
  const over = at + "b";
  await edit(editor, at);
  await click(submit);
  expect(requests(bus)).toHaveLength(1);
  expect(requests(bus)[0]?.payload.payload_bytes).toHaveLength(65536);
  expect(el(editor)).toHaveValue("");
  await edit(editor, over);
  await act(async () => {
    fireEvent.click(el(submit));
    await Promise.resolve();
  });
  expect(requests(bus)).toHaveLength(1);
  expect((el(editor) as HTMLInputElement).value.length).toBe(over.length);
});
it("FA18 Une saisie trop longue doit fournir une explication dans l’espace Activité", async () => {
  const bus = await mount();
  const tooLarge = "é".repeat(32768);
  await edit(editor, tooLarge);
  expect(measureTerminalInputBytes(tooLarge)).toBe(65537);
  await act(async () => {
    fireEvent.click(el(submit));
    await Promise.resolve();
  });
  expect(requests(bus)).toHaveLength(0);
  expect(
    el(submit).hasAttribute("disabled") ||
      /trop long|taille maximale|octets|65[ \u202f]?536/i.test(document.body.textContent),
  ).toBe(true);
});
it("FA19 Le panneau autonome doit lui aussi expliquer une saisie trop longue", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const bus = new FixtureTransport({ commands: { SendTerminalInput: ack } });
  render(
    <TerminalPanel
      terminal={{
        terminalId: id(21),
        projectId: project,
        processRunUuid: id(41),
        leaseId: id(51),
        fence: 7,
        controlRevision: 3,
        worktree: "Atelier",
        initialLines: [],
        attached: true,
      }}
      transport={bus}
      showInput
    />,
  );
  await edit(editor, "📎".repeat(16384));
  const button = el("terminal-btn-envoyer-au-terminal");
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
  expect(requests(bus)).toHaveLength(0);
  expect(
    button.hasAttribute("disabled") ||
      /trop long|taille maximale|octets|65[ \u202f]?536/i.test(document.body.textContent),
  ).toBe(true);
});
it("FA20 Une saisie hors limite ne doit pas démarrer la première étape automatique", async () => {
  const { bus } = await later();
  await edit(editor, "é".repeat(32768));
  await act(async () => {
    fireEvent.click(el(submit));
    await Promise.resolve();
  });
  expect(requests(bus)).toHaveLength(0);
  expect(bus.commands("AcquireTerminal")).toHaveLength(0);
});
