// SPDX-License-Identifier: Apache-2.0

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { t, useI18n } from "../../i18n";

export type ToastTone = "info" | "success" | "attention" | "danger";

export type ToastInput = {
  readonly title: string;
  readonly description?: string;
  readonly tone?: ToastTone;
  readonly durationMs?: number;
};

type ToastItem = ToastInput & {
  readonly id: number;
  readonly tone: ToastTone;
};

type ToastContextValue = {
  readonly notify: (toast: ToastInput) => void;
};

const ToastContext = createContext<ToastContextValue>({
  notify: () => {},
});

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

type ToastTimerEntry = {
  timer: number | null;
  remainingMs: number;
  startedAt: number | null;
  hovered: boolean;
  focused: boolean;
};

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  useI18n();
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const nextIdRef = useRef(1);
  const timersRef = useRef<Map<number, ToastTimerEntry>>(new Map());
  const viewportRef = useRef<HTMLDivElement>(null);
  const toastNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const dismiss = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (entry?.timer !== null && entry?.timer !== undefined) {
      window.clearTimeout(entry.timer);
    }
    timersRef.current.delete(id);

    const toastNode = toastNodesRef.current.get(id);
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusWasInside = Boolean(
      toastNode && activeEl instanceof Node && toastNode.contains(activeEl),
    );
    toastNodesRef.current.delete(id);

    setItems((current) => {
      const remaining = current.filter((item) => item.id !== id);
      if (focusWasInside) {
        const nextFocusTarget = returnFocusRef.current;
        if (nextFocusTarget?.isConnected) {
          queueMicrotask(() => {
            nextFocusTarget.focus();
          });
        } else if (remaining.length > 0) {
          const fallbackId = remaining[remaining.length - 1]?.id;
          queueMicrotask(() => {
            if (fallbackId !== undefined) {
              toastNodesRef.current
                .get(fallbackId)
                ?.querySelector<HTMLButtonElement>("button.ui-toast-close")
                ?.focus();
            }
          });
        }
      }
      return remaining;
    });
  }, []);

  const scheduleDismiss = useCallback(
    (id: number, delayMs: number) => {
      if (typeof window === "undefined" || delayMs <= 0) {
        return;
      }
      const entry = timersRef.current.get(id);
      if (!entry || entry.hovered || entry.focused) {
        return;
      }
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
      }
      entry.startedAt = Date.now();
      entry.remainingMs = delayMs;
      entry.timer = window.setTimeout(() => {
        dismiss(id);
      }, delayMs);
    },
    [dismiss],
  );

  const pauseToast = useCallback((id: number, reason: "hover" | "focus") => {
    const entry = timersRef.current.get(id);
    if (!entry) {
      return;
    }
    if (reason === "hover") {
      entry.hovered = true;
    } else {
      entry.focused = true;
    }
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
      if (entry.startedAt !== null) {
        const elapsed = Date.now() - entry.startedAt;
        entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
        entry.startedAt = null;
      }
    }
  }, []);

  const resumeToast = useCallback(
    (id: number, reason: "hover" | "focus") => {
      const entry = timersRef.current.get(id);
      if (!entry) {
        return;
      }
      if (reason === "hover") {
        entry.hovered = false;
      } else {
        entry.focused = false;
      }
      if (!entry.hovered && !entry.focused && entry.remainingMs > 0) {
        scheduleDismiss(id, Math.max(entry.remainingMs, 400));
      }
    },
    [scheduleDismiss],
  );

  const notify = useCallback(
    (input: ToastInput) => {
      const id = nextIdRef.current;
      nextIdRef.current += 1;
      const tone: ToastTone = input.tone ?? "info";
      const durationMs = input.durationMs ?? 3400;
      const newToast: ToastItem = { ...input, id, tone };
      setItems((current) => {
        // AUI-4472 : préserver toute notification focalisée lors d'une rafale (>= 4 éléments)
        // et nettoyer explicitement les minuteries des entrées évincées.
        const maxVisible = 4;
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        const isToastFocused = (toastId: number): boolean => {
          if (timersRef.current.get(toastId)?.focused === true) {
            return true;
          }
          const node = toastNodesRef.current.get(toastId);
          return Boolean(node && activeEl instanceof Node && node.contains(activeEl));
        };
        const nextList = [...current];
        const evictedIds: number[] = [];
        while (nextList.length >= maxVisible) {
          let evictIndex = nextList.findIndex(
            (candidate) =>
              !isToastFocused(candidate.id) &&
              timersRef.current.get(candidate.id)?.hovered !== true,
          );
          if (evictIndex === -1) {
            evictIndex = nextList.findIndex((candidate) => !isToastFocused(candidate.id));
          }
          if (evictIndex === -1) {
            break;
          }
          const [evicted] = nextList.splice(evictIndex, 1);
          if (evicted) {
            evictedIds.push(evicted.id);
          }
        }
        for (const evictedId of evictedIds) {
          const entry = timersRef.current.get(evictedId);
          if (entry?.timer !== null && entry?.timer !== undefined) {
            window.clearTimeout(entry.timer);
          }
          timersRef.current.delete(evictedId);
          toastNodesRef.current.delete(evictedId);
        }
        return [...nextList, newToast];
      });
      if (typeof window !== "undefined" && durationMs > 0) {
        timersRef.current.set(id, {
          timer: null,
          remainingMs: durationMs,
          startedAt: null,
          hovered: false,
          focused: false,
        });
        scheduleDismiss(id, durationMs);
      }
    },
    [scheduleDismiss],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const entry of timers.values()) {
        if (entry.timer !== null) {
          window.clearTimeout(entry.timer);
        }
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(() => ({ notify }), [notify]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        ref={viewportRef}
        className="ui-toast-viewport"
        aria-live="polite"
        aria-atomic="false"
        data-testid="toast-viewport"
      >
        {items.map((item) => (
          <div
            key={item.id}
            ref={(el) => {
              if (el) {
                toastNodesRef.current.set(item.id, el);
              } else {
                toastNodesRef.current.delete(item.id);
              }
            }}
            className="ui-toast"
            data-tone={item.tone}
            role={item.tone === "danger" ? "alert" : "status"}
            data-testid={`toast-item-${String(item.id)}`}
            onMouseEnter={() => {
              pauseToast(item.id, "hover");
            }}
            onMouseLeave={() => {
              resumeToast(item.id, "hover");
            }}
            onFocus={(event) => {
              const previous = event.relatedTarget;
              if (previous instanceof HTMLElement && !viewportRef.current?.contains(previous)) {
                returnFocusRef.current = previous;
              }
              pauseToast(item.id, "focus");
            }}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
                resumeToast(item.id, "focus");
              }
            }}
          >
            <span className="ui-toast-icon" aria-hidden="true">
              {item.tone === "success" ? (
                <CheckCircle2 size={16} strokeWidth={1.85} />
              ) : item.tone === "danger" || item.tone === "attention" ? (
                <AlertCircle size={16} strokeWidth={1.85} />
              ) : (
                <Info size={16} strokeWidth={1.85} />
              )}
            </span>
            <div className="ui-toast-body">
              <strong>{item.title}</strong>
              {item.description ? <span>{item.description}</span> : null}
            </div>
            <button
              type="button"
              className="ui-toast-close"
              aria-label={t("ui.components.ui.ToastProvider.fermer_la_notification_2877c2")}
              data-testid={`toast-close-${String(item.id)}`}
              onClick={() => {
                dismiss(item.id);
              }}
            >
              <X size={14} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
