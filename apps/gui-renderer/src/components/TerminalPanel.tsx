// SPDX-License-Identifier: Apache-2.0
/* eslint-disable jsx-a11y/no-noninteractive-element-interactions -- Named overflow region supports native reading keys (WCAG 2.1.1), without application-mode semantics. */

import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "../styles/terminal-emulator.css";
import { Button } from "react-aria-components";
import { ProjectContext } from "../ipc/projectContext";
import { useRuntimeContext } from "../ipc/runtimeContext";
import {
  buildSendTerminalInputCommand,
  MAX_TERMINAL_INPUT_BYTES,
  measureTerminalInputBytes,
} from "../ipc/terminalInput";
import type { CommandReceipt, TerminalProjection, TransportAdapter } from "../ipc/types";
import { formatLocalizedNumber } from "../i18n/formatters";
import { extractErrorDetails } from "../spaces/shared";
import { formatPlainTerminalLog } from "../spaces/terminals/terminalReads";
import { EmptyState } from "./ui/EmptyState";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

/**
 * Intercepter `document.createElement("style")` pour que le moteur DOM de xterm.js
 * n'injecte jamais de balise `<style>` en ligne bloquée par `style-src` (`GUI-007`, `A04-101`).
 */
export function createCspSafeXtermDocument(baseDocument: Document): Document {
  return new Proxy(baseDocument, {
    get(target, prop) {
      if (prop === "createElement") {
        return (tagName: string, options?: ElementCreationOptions) => {
          if (tagName.toLowerCase() === "style") {
            const placeholder = target.createElement("span");
            placeholder.hidden = true;
            placeholder.setAttribute("aria-hidden", "true");
            placeholder.className = "xterm-neutralized-style";
            return placeholder;
          }
          return target.createElement(tagName, options);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

function isDarkTerminalDocument(doc: Document): boolean {
  if (doc.documentElement.dataset.theme === "dark") return true;
  if (doc.documentElement.dataset.theme === "light") return false;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

function readTerminalTheme(host: HTMLElement): ITheme {
  const doc = host.ownerDocument;
  const rootStyle = window.getComputedStyle(doc.documentElement);
  const readVar = (names: readonly string[], fallback: string): string => {
    for (const name of names) {
      const value = rootStyle.getPropertyValue(name).trim();
      if (value) return value;
    }
    return fallback;
  };
  const isDark = isDarkTerminalDocument(doc);
  if (isDark) {
    const background = readVar(["--ovpt-terminal-bg", "--xterm-bg", "--ovpt-canvas"], "#0b0f14");
    const foreground = readVar(
      ["--ovpt-terminal-fg", "--xterm-fg", "--ovpt-text-primary"],
      "#f8fafc",
    );
    const selectionBackground = readVar(
      ["--ovpt-terminal-selection", "--xterm-selection"],
      "rgba(226, 250, 102, 0.34)",
    );
    return {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground,
      black: readVar(["--terminal-ansi-0", "--xterm-ansi-0"], "#b8c4d4"),
      red: readVar(["--terminal-ansi-1", "--xterm-ansi-1"], "#fca5a5"),
      green: readVar(["--terminal-ansi-2", "--xterm-ansi-2"], "#6ee7b7"),
      yellow: readVar(["--terminal-ansi-3", "--xterm-ansi-3"], "#fcd34d"),
      blue: readVar(["--terminal-ansi-4", "--xterm-ansi-4"], "#93c5fd"),
      magenta: readVar(["--terminal-ansi-5", "--xterm-ansi-5"], "#d8b4fe"),
      cyan: readVar(["--terminal-ansi-6", "--xterm-ansi-6"], "#67e8f9"),
      white: readVar(["--terminal-ansi-7", "--xterm-ansi-7"], "#e2e8f0"),
      brightBlack: readVar(["--terminal-ansi-8", "--xterm-ansi-8"], "#94a3b8"),
      brightRed: readVar(["--terminal-ansi-9", "--xterm-ansi-9"], "#fecaca"),
      brightGreen: readVar(["--terminal-ansi-10", "--xterm-ansi-10"], "#a7f3d0"),
      brightYellow: readVar(["--terminal-ansi-11", "--xterm-ansi-11"], "#fde68a"),
      brightBlue: readVar(["--terminal-ansi-12", "--xterm-ansi-12"], "#bfdbfe"),
      brightMagenta: readVar(["--terminal-ansi-13", "--xterm-ansi-13"], "#e9d5ff"),
      brightCyan: readVar(["--terminal-ansi-14", "--xterm-ansi-14"], "#a5f3fc"),
      brightWhite: readVar(["--terminal-ansi-15", "--xterm-ansi-15"], "#ffffff"),
    };
  }
  const background = readVar(
    ["--ovpt-terminal-bg-light", "--ovpt-surface-elevated", "--ovpt-canvas"],
    "#f1f5f9",
  );
  const foreground = readVar(
    ["--ovpt-terminal-fg-light", "--xterm-on-light-fg", "--ovpt-text-primary"],
    "#0f172a",
  );
  const selectionBackground = readVar(
    ["--ovpt-terminal-selection-light"],
    "rgba(226, 250, 102, 0.4)",
  );
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground,
    black: readVar(["--terminal-ansi-0", "--xterm-on-light-fg"], "#0f172a"),
    red: readVar(["--terminal-ansi-1", "--xterm-on-light-1"], "#991b1b"),
    green: readVar(["--terminal-ansi-2", "--xterm-on-light-2"], "#166534"),
    yellow: readVar(["--terminal-ansi-3", "--xterm-on-light-3"], "#854d0e"),
    blue: readVar(["--terminal-ansi-4", "--xterm-on-light-4"], "#1e40af"),
    magenta: readVar(["--terminal-ansi-5", "--xterm-on-light-5"], "#6b21a8"),
    cyan: readVar(["--terminal-ansi-6", "--xterm-on-light-6"], "#155e75"),
    white: readVar(["--terminal-ansi-7", "--xterm-on-light-0"], "#334155"),
    brightBlack: readVar(["--terminal-ansi-8"], "#475569"),
    brightRed: readVar(["--terminal-ansi-9"], "#b91c1c"),
    brightGreen: readVar(["--terminal-ansi-10"], "#14532d"),
    brightYellow: readVar(["--terminal-ansi-11"], "#713f12"),
    brightBlue: readVar(["--terminal-ansi-12"], "#1e3a8a"),
    brightMagenta: readVar(["--terminal-ansi-13"], "#581c87"),
    brightCyan: readVar(["--terminal-ansi-14"], "#164e63"),
    brightWhite: readVar(["--terminal-ansi-15"], "#0f172a"),
  };
}

function applyHostTerminalTokens(host: HTMLElement, theme: ITheme, isDark: boolean): void {
  host.dataset.terminalTheme = isDark ? "dark" : "light";
  if (theme.background) {
    host.style.setProperty("--xterm-bg", theme.background);
  }
  if (theme.foreground) {
    host.style.setProperty("--xterm-fg", theme.foreground);
  }
  if (theme.selectionBackground) {
    host.style.setProperty("--xterm-selection", theme.selectionBackground);
  }
}

function canBufferScroll(view: TerminalView, direction: number): boolean {
  const { viewportY, baseY } = view.instance.buffer.active;
  if (baseY <= 0 || direction === 0) return false;
  return direction < 0 ? viewportY > 0 : viewportY < baseY;
}

function terminalFontMetrics(host: HTMLElement) {
  const style = window.getComputedStyle(host);
  const cssFontSize = parseFloat(style.fontSize) || 15;
  const scale = Number(host.ownerDocument.documentElement.dataset.uiScale);
  return {
    style,
    // The shell's active setting is already committed when this observer runs,
    // while a rem-dependent computed style can still reflect the prior layout.
    fontSize: [100, 125, 150, 200].includes(scale) ? (15 * scale) / 100 : cssFontSize,
    lineHeight: (parseFloat(style.lineHeight) || cssFontSize * 1.4) / cssFontSize,
  };
}

type ScrollAnchor = {
  terminalKey: string;
  historyKey: string;
  line: number;
  atBottom: boolean;
  logicalLine?: number;
  logicalColumn?: number;
};
type TerminalOutput = { text: string; historyKey: string };
type TerminalView = {
  host: HTMLElement;
  instance: Terminal;
  terminalKey: string;
  historyKey: string;
  rendered: string;
  pending: TerminalOutput | null;
  writing: boolean;
  needsReplay: boolean;
  ready: boolean;
  renderedOnce: boolean;
  disposed: boolean;
  // Only reading gestures or an explicit history-page change update this intent.
  // xterm notifications describe layout/parser state and cannot replace it.
  intent: ScrollAnchor;
  restoring: boolean;
  expectedViewportY: number | null;
};

function readScrollAnchor(view: TerminalView, atBottom?: boolean): ScrollAnchor {
  const active = view.instance.buffer.active;
  view.host.dataset.terminalViewportY = String(active.viewportY);
  view.host.dataset.terminalBaseY = String(active.baseY);
  const anchor: ScrollAnchor = {
    terminalKey: view.terminalKey,
    historyKey: view.intent.historyKey,
    line: active.viewportY,
    atBottom: atBottom ?? active.viewportY === active.baseY,
  };
  if (!anchor.atBottom && active.getLine(0)) {
    let logicalLine = 0;
    let start = 0;
    for (let row = 1; row <= active.viewportY; row += 1) {
      if (!active.getLine(row)?.isWrapped) {
        logicalLine += 1;
        start = row;
      }
    }
    anchor.logicalLine = logicalLine;
    anchor.logicalColumn = (active.viewportY - start) * view.instance.cols;
  }
  return anchor;
}

function viewportMatchesBuffer(view: TerminalView): boolean {
  const viewport = view.instance.element?.querySelector<HTMLElement>(".xterm-viewport");
  if (!viewport || viewport.clientHeight <= 0) return false;
  const rowHeight = viewport.clientHeight / view.instance.rows;
  // Match xterm Viewport._handleScroll: native thumb positions are pixels,
  // and xterm rounds them to a buffer row rather than snapping every pixel.
  return Math.round(viewport.scrollTop / rowHeight) === view.instance.buffer.active.viewportY;
}

function restoreScrollAnchor(view: TerminalView, anchor: ScrollAnchor, knownTransition = false) {
  if (view.restoring) return;
  const previousY = view.instance.buffer.active.viewportY;
  view.restoring = true;
  try {
    if (anchor.atBottom) {
      view.instance.scrollToBottom();
      return;
    }
    const buffer = view.instance.buffer.active;
    let target = anchor.line;
    if (anchor.logicalLine !== undefined && buffer.getLine(0)) {
      target = 0;
      let logicalLine = 0;
      while (target + 1 < buffer.length && logicalLine < anchor.logicalLine) {
        target += 1;
        if (!buffer.getLine(target)?.isWrapped) logicalLine += 1;
      }
      let end = target + 1;
      while (end < buffer.length && buffer.getLine(end)?.isWrapped) end += 1;
      target = Math.min(
        end - 1,
        target + Math.floor((anchor.logicalColumn ?? 0) / view.instance.cols),
      );
    }
    view.instance.scrollToLine(target);
  } finally {
    view.restoring = false;
    const currentY = view.instance.buffer.active.viewportY;
    // A passive render can observe the first native thumb event before xterm
    // updates ydisp. A no-op scroll must not invent a programmatic wait that
    // would reject the next valid native event. Writes/reflows still own sync.
    if (knownTransition || currentY !== previousY || view.expectedViewportY !== null)
      view.expectedViewportY = viewportMatchesBuffer(view) ? null : currentY;
    readScrollAnchor(view);
  }
}

/** Coalesce reads while xterm parses, without disposing a live scroll viewport. */
function flushTerminalOutput(view: TerminalView) {
  if (view.disposed || !view.ready || view.writing) return;
  if (!view.pending) {
    if (view.needsReplay && view.rendered.length > 0) {
      replayRenderedAfterResize(view);
    }
    return;
  }
  const output = view.pending;
  view.pending = null;
  const forceReplay = view.needsReplay;
  if (!forceReplay && output.text === view.rendered && output.historyKey === view.historyKey) {
    return;
  }
  view.needsReplay = false;
  const changedPage = output.historyKey !== view.historyKey;
  if (changedPage)
    view.intent = {
      terminalKey: view.terminalKey,
      historyKey: output.historyKey,
      line: 0,
      atBottom: false,
    };
  const appending = !forceReplay && !changedPage && output.text.startsWith(view.rendered);
  const text = appending ? output.text.slice(view.rendered.length) : output.text;
  view.writing = true;
  if (!appending) view.instance.reset();
  const complete = () => {
    if (view.disposed) return;
    view.rendered = output.text;
    view.historyKey = output.historyKey;
    restoreScrollAnchor(view, view.intent, true);
    view.writing = false;
    flushTerminalOutput(view);
  };
  if (text.length > 0) view.instance.write(text, complete);
  else complete();
}

/** AUI-4743 : restaure la projection complète après changement de colonnes sans dupliquer les lignes ni perdre la position. */
function replayRenderedAfterResize(view: TerminalView) {
  if (view.disposed || !view.ready || view.writing || view.rendered.length === 0) return;
  const snapshot = view.rendered;
  view.needsReplay = false;
  view.writing = true;
  view.instance.reset();
  const complete = () => {
    if (view.disposed) return;
    restoreScrollAnchor(view, view.intent, true);
    view.writing = false;
    flushTerminalOutput(view);
  };
  view.instance.write(snapshot, complete);
}

type TerminalPanelProps = {
  terminal: TerminalProjection | null;
  transport: TransportAdapter;
  emptyLabel?: string;
  emptyTitle?: string;
  emptyAction?: ReactNode;
  showInput?: boolean;
  onInputSent?: () => void;
  historyKey?: string;
  demoNotice?: string | null;
};

export function TerminalPanel({
  terminal,
  transport,
  emptyLabel = t("ui.components.TerminalPanel.aucun_terminal_actif_rattach_47a07b"),
  emptyTitle,
  emptyAction,
  showInput = true,
  onInputSent,
  historyKey = "live",
  demoNotice = null,
}: TerminalPanelProps) {
  useI18n();
  const runtime = useRuntimeContext();
  const projectCtx = useContext(ProjectContext);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const terminalViewRef = useRef<TerminalView | null>(null);
  const [rendererEpoch, setRendererEpoch] = useState(0);
  const [emulatorUnavailable, setEmulatorUnavailable] = useState(false);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const userScrollRef = useRef(false);
  const captureUserScroll = (atBottom?: boolean) => {
    const view = terminalViewRef.current;
    if (view && !view.disposed && !view.restoring) view.intent = readScrollAnchor(view, atBottom);
  };
  const ptyInputRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const terminalKey = terminal
    ? `${terminal.terminalId ?? "proc"}:${terminal.processRunUuid}:${String(terminal.fence)}`
    : "none";
  const currentTerminalKeyRef = useRef(terminalKey);
  currentTerminalKeyRef.current = terminalKey;
  const [commandInputState, setCommandInputState] = useState<{
    readonly key: string;
    readonly value: string;
  }>({ key: terminalKey, value: "" });
  const [inputSeqByKey, setInputSeqByKey] = useState<Readonly<Record<string, number>>>({});
  const [extraLinesState, setExtraLinesState] = useState<{
    key: string;
    lines: string[];
  }>({ key: "", lines: [] });
  const [lastReceiptState, setLastReceiptState] = useState<{
    readonly key: string;
    readonly receipt: CommandReceipt | null;
  }>({ key: "", receipt: null });
  const [statusMessageState, setStatusMessageState] = useState<{
    readonly key: string;
    readonly message: string;
  }>({ key: "", message: t("ui.components.TerminalPanel.lecture_bornee_active_ab3193") });
  const [sendingForKey, setSendingForKey] = useState<string | null>(null);

  const commandInput = commandInputState.key === terminalKey ? commandInputState.value : "";
  const lastReceipt = lastReceiptState.key === terminalKey ? lastReceiptState.receipt : null;
  const statusMessage =
    statusMessageState.key === terminalKey
      ? statusMessageState.message
      : t("ui.components.TerminalPanel.lecture_bornee_active_ab3193");
  const isSending = sendingForKey === terminalKey;

  const lines = useMemo<readonly string[]>(() => {
    const base = terminal?.initialLines ?? [];
    const extra = extraLinesState.key === terminalKey ? extraLinesState.lines : [];
    return [...base, ...extra].slice(-2000);
  }, [extraLinesState, terminal, terminalKey]);

  const output = useMemo(() => ({ text: lines.join("\r\n"), historyKey }), [lines, historyKey]);
  const latestOutputRef = useRef(output);
  useEffect(() => {
    latestOutputRef.current = output;
  }, [output]);

  useEffect(() => {
    const host = xtermHostRef.current;
    if (!host || terminalKey === "none") {
      return;
    }

    let instance: Terminal | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let scrollSubscription: { dispose: () => void } | null = null;
    let renderSubscription: { dispose: () => void } | null = null;
    let scaleObserver: MutationObserver | null = null;
    let disposed = false;
    let resizing = false;
    let view: TerminalView | null = null;
    let measureContext: CanvasRenderingContext2D | null = null;
    let viewportElement: HTMLElement | null = null;
    const nativeViewportScroll = () => {
      if (!view || view.disposed || !view.ready || view.writing || resizing || view.restoring)
        return;
      if (view.expectedViewportY !== null) {
        if (
          view.instance.buffer.active.viewportY === view.expectedViewportY &&
          viewportMatchesBuffer(view)
        )
          view.expectedViewportY = null;
        return;
      }
      // xterm suppresses its public onScroll for native scrollbar events. Its
      // viewport listener has already updated the buffer before this listener.
      // Accept that settled pair, without requiring a pointer event from browser chrome.
      if (viewportMatchesBuffer(view)) view.intent = readScrollAnchor(view);
    };
    const endPointerScroll = () => {
      if (view && !view.disposed && userScrollRef.current) view.intent = readScrollAnchor(view);
      userScrollRef.current = false;
    };
    let gestureRemainder = 0;
    let touchY: number | null = null;
    const rowHeight = () => {
      const row = instance?.element?.querySelector<HTMLElement>(".xterm-rows > div");
      const metrics = terminalFontMetrics(host);
      return row?.getBoundingClientRect().height || metrics.fontSize * metrics.lineHeight;
    };
    const scrollFromGesture = (lines: number): boolean => {
      if (!view || view.disposed || !canBufferScroll(view, lines)) {
        gestureRemainder = 0;
        return false;
      }
      gestureRemainder += lines;
      const wholeLines = Math.trunc(gestureRemainder);
      if (!wholeLines) return true;
      gestureRemainder -= wholeLines;
      userScrollRef.current = true;
      try {
        view.instance.scrollLines(wholeLines);
        view.intent = readScrollAnchor(view);
      } finally {
        userScrollRef.current = false;
      }
      return true;
    };
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? (event.touches[0]?.clientY ?? null) : null;
    };
    const touchMove = (event: TouchEvent) => {
      const current = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
      if (touchY === null || current === undefined) return;
      const deltaLines = (touchY - current) / rowHeight();
      touchY = current;
      if (scrollFromGesture(deltaLines)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const touchEnd = () => {
      touchY = null;
    };
    const fonts = Reflect.get(host.ownerDocument, "fonts") as FontFaceSet | undefined;
    const flushWhenMeasured = () => {
      if (!view || view.disposed || view.ready || !view.renderedOnce) return;
      const viewport = view.instance.element?.querySelector(".xterm-viewport");
      if (!(viewport instanceof HTMLElement) || viewport.clientHeight <= 0) return;
      view.ready = true;
      flushTerminalOutput(view);
    };
    const fit = () => {
      if (!instance || disposed) return;
      const hostWidth = host.clientWidth;
      const { style, fontSize, lineHeight } = terminalFontMetrics(host);
      const fontFamily = style.fontFamily || 'ui-monospace, "SF Mono", Menlo, monospace';
      if (
        instance.options.fontSize !== fontSize ||
        instance.options.fontFamily !== fontFamily ||
        instance.options.lineHeight !== lineHeight
      ) {
        // The CSP-safe DOM renderer cannot invalidate its private glyph-spacing
        // cache through xterm's public API. Rebuild only this view with the new
        // font. The process, lease, input sequence and focusable host are retained.
        setRendererEpoch((epoch) => epoch + 1);
        return;
      }
      // Measure one cell with the exact configured font. xterm's DOM width cache
      // contains multi-character samples and may still describe its prior font.
      if (measureContext)
        measureContext.font = `${String(fontSize)}px ${instance.options.fontFamily}`;
      const measuredWidth = measureContext?.measureText("W").width;
      const cellWidth = measuredWidth && measuredWidth > 0 ? measuredWidth : fontSize * 0.6;
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const width = hostWidth - padding;
      if (width > 0) {
        const cols = Math.max(2, Math.min(120, Math.floor(width / cellWidth)));
        if (instance.cols !== cols) {
          const anchor = view?.intent;
          resizing = true;
          try {
            instance.resize(cols, 10);
            if (view && anchor) {
              restoreScrollAnchor(view, anchor, true);
              readScrollAnchor(view);
            }
          } finally {
            resizing = false;
          }
          if (view && view.ready && (view.writing || view.rendered.length > 0)) {
            if (view.writing) {
              view.needsReplay = true;
            } else {
              replayRenderedAfterResize(view);
            }
          }
        }
      }
      host.dataset.terminalFontSize = String(instance.options.fontSize);
      host.dataset.terminalLineHeight = String(instance.options.lineHeight);
      host.dataset.terminalCols = String(instance.cols);
      flushWhenMeasured();
    };
    setEmulatorUnavailable(false);
    try {
      measureContext = host.ownerDocument.createElement("canvas").getContext("2d");
      const { style, fontSize, lineHeight } = terminalFontMetrics(host);
      const initialTheme = readTerminalTheme(host);
      applyHostTerminalTokens(host, initialTheme, isDarkTerminalDocument(host.ownerDocument));
      instance = new Terminal({
        convertEol: true,
        disableStdin: true,
        scrollback: 2000,
        allowProposedApi: false,
        documentOverride: createCspSafeXtermDocument(host.ownerDocument),
        fontFamily: style.fontFamily || 'ui-monospace, "SF Mono", Menlo, monospace',
        fontSize,
        lineHeight,
        theme: initialTheme,
        // Neutralise explicitement les liens OSC 8 (ADR-03).
        linkHandler: {
          activate: () => {},
        },
        rows: 10,
        cols: 64,
      });
      instance.open(host);
      // Keep old cells physically stable until the replacement view is ready.
      // The global rem change must not resize an existing DOM renderer first.
      if (instance.element) {
        instance.element.style.fontSize = `${String(fontSize)}px`;
        instance.element.style.fontFamily = instance.options.fontFamily ?? "monospace";
        instance.element.style.lineHeight = String(lineHeight);
      }
      // Input is exposed by our labelled field; the disabled internal textarea
      // must not interrupt keyboard access from the scroll region to its mirror.
      if (instance.textarea) instance.textarea.tabIndex = -1;
      // Chromium also makes overflow containers implicit tab stops. The outer
      // named region owns reading keys; its anonymous viewport is redundant.
      const viewport = instance.element?.querySelector<HTMLElement>(".xterm-viewport");
      if (viewport) viewport.tabIndex = -1;
      fit();
      const initial = latestOutputRef.current;
      const saved = scrollAnchorRef.current;
      view = {
        host,
        instance,
        terminalKey,
        historyKey: initial.historyKey,
        rendered: "",
        pending: initial,
        writing: false,
        needsReplay: false,
        ready: false,
        renderedOnce: false,
        disposed: false,
        restoring: false,
        expectedViewportY: null,
        intent:
          saved?.terminalKey === terminalKey && saved.historyKey === initial.historyKey
            ? saved
            : { terminalKey, historyKey: initial.historyKey, line: 0, atBottom: true },
      };
      terminalViewRef.current = view;
      viewportElement = instance.element?.querySelector<HTMLElement>(".xterm-viewport") ?? null;
      viewportElement?.addEventListener("scroll", nativeViewportScroll);
      // Native wheel scrolling is asynchronous. Apply the public xterm scroll
      // operation and its reading intent together instead of guessing its timing.
      instance.attachCustomWheelEventHandler((event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || !event.deltaY) return true;
        const lines =
          event.deltaMode === 1
            ? event.deltaY
            : event.deltaMode === 2
              ? event.deltaY * (instance?.rows ?? 10)
              : event.deltaY / rowHeight();
        if (!scrollFromGesture(lines)) {
          return false;
        }
        event.preventDefault();
        return false;
      });
      host.addEventListener("touchstart", touchStart, { passive: true });
      host.addEventListener("touchmove", touchMove, { passive: false, capture: true });
      host.addEventListener("touchend", touchEnd);
      host.addEventListener("touchcancel", touchEnd);
      // Complete xterm's initial render/dimension pass before replaying history.
      // Earlier writes let the viewport compute its scroll area before that pass.
      renderSubscription = instance.onRender(() => {
        if (view && !view.disposed && !view.ready) {
          view.renderedOnce = true;
          flushWhenMeasured();
        } else if (view && !view.disposed && !view.writing && !resizing) {
          restoreScrollAnchor(view, view.intent);
        }
      });
      scrollSubscription = instance.onScroll(() => {
        if (!view || view.disposed) return;
        if (userScrollRef.current && !view.restoring) view.intent = readScrollAnchor(view);
        else if (view.ready && !view.writing && !resizing && !view.restoring)
          restoreScrollAnchor(view, view.intent);
        else readScrollAnchor(view);
      });
      readScrollAnchor(view);
      flushTerminalOutput(view);
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(fit);
        resizeObserver.observe(host);
      }
      const syncAppearance = () => {
        if (instance && !disposed) {
          const nextTheme = readTerminalTheme(host);
          applyHostTerminalTokens(host, nextTheme, isDarkTerminalDocument(host.ownerDocument));
          instance.options.theme = nextTheme;
        }
        fit();
      };
      scaleObserver = new MutationObserver(syncAppearance);
      scaleObserver.observe(host.ownerDocument.documentElement, {
        attributes: true,
        attributeFilter: ["data-ui-scale", "data-theme", "style", "class"],
      });
      window.addEventListener("resize", fit);
      window.addEventListener("pointerup", endPointerScroll);
      window.addEventListener("pointercancel", endPointerScroll);
      fonts?.addEventListener("loadingdone", fit);
      void fonts?.ready.then(fit);
    } catch {
      // Échec d'initialisation de l'émulateur : révéler le miroir texte accessible.
      terminalViewRef.current = null;
      setEmulatorUnavailable(true);
    }

    return () => {
      disposed = true;
      if (view) {
        scrollAnchorRef.current = view.intent;
        view.disposed = true;
      }
      renderSubscription?.dispose();
      viewportElement?.removeEventListener("scroll", nativeViewportScroll);
      host.removeEventListener("touchstart", touchStart);
      host.removeEventListener("touchmove", touchMove, true);
      host.removeEventListener("touchend", touchEnd);
      host.removeEventListener("touchcancel", touchEnd);
      scrollSubscription?.dispose();
      resizeObserver?.disconnect();
      scaleObserver?.disconnect();
      window.removeEventListener("resize", fit);
      window.removeEventListener("pointerup", endPointerScroll);
      window.removeEventListener("pointercancel", endPointerScroll);
      fonts?.removeEventListener("loadingdone", fit);
      terminalViewRef.current = null;
      instance?.dispose();
    };
  }, [terminalKey, rendererEpoch]);

  useEffect(() => {
    const view = terminalViewRef.current;
    if (!view || view.terminalKey !== terminalKey) return;
    view.pending = output;
    flushTerminalOutput(view);
  }, [output, terminalKey, rendererEpoch]);

  if (!terminal) {
    return (
      <section className="panel-card terminal-output-panel" aria-labelledby={titleId}>
        <div className="panel-header">
          <div>
            <h2 id={titleId} className="panel-title">
              Terminal
            </h2>
          </div>
          <span className="badge" data-testid="terminal-badge-inactif">
            {t("ui.components.TerminalPanel.inactif_d2e033")}
          </span>
        </div>
        {emptyAction ? (
          <div role="status" data-testid="terminal-empty-state">
            <EmptyState
              compact
              title={emptyTitle ?? emptyLabel}
              {...(emptyTitle ? { description: emptyLabel } : {})}
              action={emptyAction}
              testId="terminal-empty-empty-title-empty-label"
            />
          </div>
        ) : (
          <p className="space-empty-note" role="status" data-testid="terminal-empty-state">
            {emptyLabel}
          </p>
        )}
      </section>
    );
  }

  const effectiveSeq = Math.max(inputSeqByKey[terminalKey] ?? 1, terminal.nextInputSeq ?? 1);
  const effectiveProjectId = terminal.projectId ?? projectCtx?.projectId ?? null;
  const hasVerifiedTarget = Boolean(effectiveProjectId && terminal.terminalId);
  const inputByteLength = measureTerminalInputBytes(commandInput);
  const inputTooLarge = inputByteLength > MAX_TERMINAL_INPUT_BYTES;
  const canSend = Boolean(
    !readOnlySession &&
    !isSending &&
    hasVerifiedTarget &&
    terminal.leaseId &&
    commandInput.trim().length > 0 &&
    !inputTooLarge,
  );
  const sendDisabledReason = readOnlySession
    ? t("ui.components.TerminalPanel.envoi_desactive_en_session_l_b11ea9")
    : isSending
      ? "Envoi de la commande en cours…"
      : !hasVerifiedTarget
        ? t("ui.components.TerminalPanel.vue_consultative_le_projet_a_18582a")
        : !terminal.leaseId
          ? t("ui.components.TerminalPanel.session_interactive_non_acqu_3ef3d9")
          : inputTooLarge
            ? t("ui.components.TerminalPanel.commande_trop_longue_octets", {
                bytes: formatLocalizedNumber(inputByteLength),
                max: formatLocalizedNumber(MAX_TERMINAL_INPUT_BYTES),
              })
            : commandInput.trim().length === 0
              ? t("ui.components.TerminalPanel.saisissez_une_commande_pour__7ab543")
              : null;

  const handleSendCommand = async (): Promise<void> => {
    if (readOnlySession || isSending || inputTooLarge) {
      return;
    }
    const targetKey = terminalKey;
    const submittedText = commandInput;
    const sentSeq = effectiveSeq;
    const command = buildSendTerminalInputCommand({
      projectId: effectiveProjectId,
      terminalId: terminal.terminalId ?? null,
      processRunUuid: terminal.processRunUuid,
      leaseId: terminal.leaseId,
      fence: terminal.fence,
      controlRevision: terminal.controlRevision ?? terminal.fence,
      inputSeq: sentSeq,
      inputText: submittedText,
    });
    if (!command) {
      return;
    }
    setSendingForKey(targetKey);
    setStatusMessageState({ key: targetKey, message: "Envoi en cours…" });
    try {
      const receipt = await transport.submitCommand("SendTerminalInput", command);
      const isCurrentTarget = currentTerminalKeyRef.current === targetKey;
      const receiptMatches =
        receipt.command_id === command.command_id && receipt.aggregate_id === command.aggregate_id;
      if (isCurrentTarget) {
        setLastReceiptState({ key: targetKey, receipt });
      }
      if (receiptMatches && (receipt.state === "accepted" || receipt.state === "completed")) {
        setInputSeqByKey((prev) => ({
          ...prev,
          [targetKey]: Math.max(prev[targetKey] ?? 1, sentSeq + 1),
        }));
        if (isCurrentTarget) {
          const echoLine = `> ${submittedText.trim()}`;
          setExtraLinesState((prev) => ({
            key: targetKey,
            lines: prev.key === targetKey ? [...prev.lines, echoLine].slice(-2000) : [echoLine],
          }));
          setStatusMessageState({
            key: targetKey,
            message: t("ui.components.TerminalPanel.commande_envoyee_00277c"),
          });
          setCommandInputState((prev) =>
            prev.key === targetKey && prev.value === submittedText
              ? { key: targetKey, value: "" }
              : prev,
          );
          onInputSent?.();
        }
      } else if (isCurrentTarget) {
        setStatusMessageState({
          key: targetKey,
          message: t("ui.components.TerminalPanel.envoi_refuse_par_le_service_5210f3"),
        });
        ptyInputRef.current?.focus();
      }
    } catch (error) {
      if (currentTerminalKeyRef.current === targetKey) {
        const details = extractErrorDetails(error);
        setStatusMessageState({
          key: targetKey,
          message: t("ui.components.TerminalPanel.echec_de_l_envoi_vers_le_ter_6edfdb", {
            p0: details.message,
          }),
        });
        ptyInputRef.current?.focus();
      }
    } finally {
      setSendingForKey((prev) => (prev === targetKey ? null : prev));
    }
  };

  return (
    <section className="panel-card terminal-output-panel" aria-labelledby={titleId}>
      <div className="panel-header">
        <div>
          <h2 id={titleId} className="panel-title">
            {demoNotice
              ? t("ui.components.TerminalPanel.terminal_exemple_de_demonstr_baf705")
              : "Terminal"}
          </h2>
          {demoNotice ? (
            <p className="space-subtitle" data-testid="terminal-demo-provenance-notice">
              {demoNotice}
            </p>
          ) : null}
          <TechnicalDetails
            title={t("ui.components.TerminalPanel.details_techniques_du_termin_f7ab83")}
            entries={[
              { label: "Processus", value: terminal.processRunUuid, copyable: true },
              { label: "Espace de travail", value: terminal.worktree },
              { label: "Session de contrôle", value: terminal.leaseId ?? "non acquise" },
              { label: "Barrière", value: terminal.fence, mono: false },
            ]}
          />
        </div>
        {showInput ? (
          <div className="header-meta">
            <span className="badge" role="status" data-testid="terminal-alert-item-l848">
              {statusMessage}
            </span>
          </div>
        ) : null}
      </div>

      {emulatorUnavailable ? (
        <p
          role="status"
          className="space-muted space-mb-2"
          data-testid="terminal-emulator-fallback-notice"
        >
          {t("ui.components.TerminalPanel.l_emulateur_terminal_interac_d65f7f")}{" "}
        </p>
      ) : null}

      <div
        ref={xtermHostRef}
        className="xterm-host terminal-emulator"
        data-testid="xterm-container"
        role="region"
        aria-label={t("ui.components.TerminalPanel.vue_emulateur_terminal_52c20f")}
        hidden={emulatorUnavailable}
        aria-hidden={emulatorUnavailable || undefined}
        tabIndex={emulatorUnavailable ? -1 : 0}
        onKeyDown={(event) => {
          if (
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.target !== event.currentTarget
          )
            return;
          const view = terminalViewRef.current;
          if (
            !view ||
            !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)
          )
            return;
          const instance = view.instance;
          const previousY = instance.buffer.active.viewportY;
          const direction = ["ArrowUp", "PageUp", "Home"].includes(event.key) ? -1 : 1;
          const couldScroll = canBufferScroll(view, direction);
          userScrollRef.current = true;
          try {
            switch (event.key) {
              case "ArrowUp":
                instance.scrollLines(-1);
                break;
              case "ArrowDown":
                instance.scrollLines(1);
                break;
              case "PageUp":
                instance.scrollPages(-1);
                break;
              case "PageDown":
                instance.scrollPages(1);
                break;
              case "Home":
                instance.scrollToTop();
                break;
              case "End":
                instance.scrollToBottom();
                break;
              default:
                return;
            }
            const atBottom =
              event.key === "End"
                ? true
                : ["Home", "ArrowUp", "PageUp"].includes(event.key)
                  ? false
                  : undefined;
            captureUserScroll(atBottom);
            if (instance.buffer.active.viewportY !== previousY)
              view.expectedViewportY = viewportMatchesBuffer(view)
                ? null
                : instance.buffer.active.viewportY;
          } finally {
            userScrollRef.current = false;
          }
          if (couldScroll || instance.buffer.active.viewportY !== previousY) {
            event.preventDefault();
          }
        }}
        onPointerDownCapture={() => {
          userScrollRef.current = true;
        }}
        onPointerUpCapture={() => {
          captureUserScroll();
          userScrollRef.current = false;
        }}
        onPointerCancel={() => {
          captureUserScroll();
          userScrollRef.current = false;
        }}
      />

      <details
        className="ovpt-disclosure local-disclosure terminal-text-view"
        {...(emulatorUnavailable ? { open: true } : {})}
      >
        <summary data-testid="terminal-disclosure-sortie-en-texte">
          {t("ui.components.TerminalPanel.sortie_en_texte_91837b")}
        </summary>
        <pre
          className="mono space-code-preview"
          aria-label={t("ui.components.TerminalPanel.journal_textuel_borne_du_ter_aeedb4")}
        >
          {formatPlainTerminalLog(lines)}
        </pre>
      </details>

      {showInput && hasVerifiedTarget ? (
        <form
          className="space-inline-form space-mt-2"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSendCommand();
          }}
          data-testid="terminal-form-item-l961"
        >
          <label className="space-field">
            <span>{t("ui.components.TerminalPanel.commande_478443")}</span>
            <input
              ref={ptyInputRef}
              className="control-input mono"
              data-testid="terminals-pty-input"
              value={commandInput}
              disabled={readOnlySession}
              placeholder={t("ui.components.TerminalPanel.saisir_une_commande_b774e1")}
              onChange={(e) => {
                const nextValue = e.currentTarget.value;
                setCommandInputState({ key: terminalKey, value: nextValue });
              }}
            />
          </label>
          <Button
            type="submit"
            className="control-button control-button-primary"
            isPending={isSending}
            isDisabled={!canSend}
            data-testid="terminal-btn-envoyer-au-terminal"
          >
            {t("ui.components.TerminalPanel.envoyer_au_terminal_ca5742")}{" "}
          </Button>
        </form>
      ) : null}
      {showInput && !hasVerifiedTarget ? (
        <div
          className="space-actions space-mt-2"
          role="status"
          data-testid="terminal-consultative-notice"
        >
          <p className="space-muted">{sendDisabledReason}</p>
          <Button
            className="control-button"
            onPress={() => {
              runtime.openTerminalActivity();
            }}
            data-testid="terminal-btn-ouvrir-dans-activite-et-term"
          >
            {t("ui.components.TerminalPanel.ouvrir_dans_activite_et_term_dd653c")}{" "}
          </Button>
        </div>
      ) : showInput && sendDisabledReason ? (
        <p className="space-muted space-mt-1">{sendDisabledReason}</p>
      ) : null}

      {lastReceipt ? (
        <TechnicalDetails
          title={t("ui.components.TerminalPanel.dernier_accuse_d_envoi_efb36d")}
          className="space-mt-2"
          entries={[
            { label: "Reçu", value: lastReceipt.receipt_id, copyable: true },
            { label: "État", value: lastReceipt.state },
            { label: "Révision", value: lastReceipt.new_revision, mono: false },
          ]}
        />
      ) : null}
    </section>
  );
}
