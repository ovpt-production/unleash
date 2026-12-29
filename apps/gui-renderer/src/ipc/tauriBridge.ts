// SPDX-License-Identifier: Apache-2.0
import { M0_PROJECT } from "../data/m0Fixtures";
import { reportNodeCount } from "./connectedProjections";
import type {
  CommandReceipt,
  EventCursor,
  GuiCommandInput,
  GuiQueryInput,
  GuiStreamNotification,
  GuiSubscribeInput,
  MarkdownBlockNode,
  MarkdownDocumentAst,
  MarkdownInlineNode,
  NativeSecretImportOutcome,
  NativeSecretImportSpec,
  OperationName,
  QueryResponse,
  StreamSubscription,
  TransportAdapter,
} from "./types";

/**
 * Opérations sans groupe PAR dans `.claude/catalog/operations.json` :
 * jamais exposées au renderer GUI (`ADR-03` amendement R7).
 */
export const FORBIDDEN_GUI_OPERATIONS: ReadonlySet<OperationName> = new Set<OperationName>([
  "Hello",
  "RecordClaim",
  "RecordObservation",
  "RecordJudgment",
]);

export function operationToTauriCommand(operation: OperationName): string {
  const snake = operation
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  return `op_${snake}`;
}

export function isExposedGuiOperation(operation: OperationName): boolean {
  return !FORBIDDEN_GUI_OPERATIONS.has(operation);
}

export function assertExposedGuiOperation(operation: OperationName): void {
  if (!isExposedGuiOperation(operation)) {
    throw new Error(
      `Opération interdite côté renderer GUI (${operation}) : réservée au canal daemon/worker.`,
    );
  }
}

type TauriChannelMessage<T> = {
  message?: T;
  index?: number;
  end?: boolean;
};

type TauriInternals = {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  transformCallback?(
    callback: (response: TauriChannelMessage<GuiStreamNotification>) => void,
    once?: boolean,
  ): number;
  unregisterCallback?(id: number): void;
};

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") {
    return null;
  }
  const candidate = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  if (candidate && typeof candidate.invoke === "function") {
    return candidate;
  }
  return null;
}

export function hasTauriInternals(): boolean {
  return getTauriInternals() !== null;
}

export function sanitizeHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fallback local purement présentationnel utilisé uniquement hors hôte Tauri (Vitest / aperçu navigateur).
 * En runtime Tauri, l'AST Markdown provient exclusivement du parseur Rust `pulldown-cmark`.
 */
export function buildSafeFallbackMarkdownAst(markdown: string): MarkdownDocumentAst {
  const lines = markdown.split(/\r?\n/);
  const blocks: MarkdownBlockNode[] = [];
  let blockedRawHtml = 0;
  let blockedUrls = 0;

  const parseInlines = (text: string): MarkdownInlineNode[] => {
    const nodes: MarkdownInlineNode[] = [];
    let buffer = "";
    let idx = 0;

    const flushBuffer = (): void => {
      if (buffer.length > 0) {
        nodes.push({ kind: "text", text: buffer });
        buffer = "";
      }
    };

    while (idx < text.length) {
      const ch = text[idx];
      if (ch === "`") {
        const end = text.indexOf("`", idx + 1);
        if (end > idx + 1) {
          flushBuffer();
          nodes.push({ kind: "code", text: text.slice(idx + 1, end) });
          idx = end + 1;
          continue;
        }
      } else if (ch === "*" && text[idx + 1] === "*") {
        const end = text.indexOf("**", idx + 2);
        if (end > idx + 2) {
          flushBuffer();
          nodes.push({ kind: "strong", children: parseInlines(text.slice(idx + 2, end)) });
          idx = end + 2;
          continue;
        }
      } else if (ch === "*") {
        const end = text.indexOf("*", idx + 1);
        if (end > idx + 1) {
          flushBuffer();
          nodes.push({ kind: "emphasis", children: parseInlines(text.slice(idx + 1, end)) });
          idx = end + 1;
          continue;
        }
      } else if (ch === "[") {
        const closeBracket = text.indexOf("]", idx + 1);
        if (closeBracket > idx + 1 && text[closeBracket + 1] === "(") {
          const closeParen = text.indexOf(")", closeBracket + 2);
          if (closeParen > closeBracket + 2) {
            flushBuffer();
            const label = text.slice(idx + 1, closeBracket);
            const rawHref = text.slice(closeBracket + 2, closeParen);
            const safeHref = sanitizeHttpUrl(rawHref);
            if (safeHref === null) {
              blockedUrls += 1;
              nodes.push({ kind: "text", text: `${label} [URL bloquée]` });
            } else {
              nodes.push({
                kind: "link",
                href: safeHref,
                title: null,
                children: parseInlines(label),
              });
            }
            idx = closeParen + 1;
            continue;
          }
        }
      }
      buffer += ch ?? "";
      idx += 1;
    }

    flushBuffer();
    return nodes.length > 0 ? nodes : [{ kind: "text", text: "" }];
  };

  let inCode = false;
  let codeLang: string | null = null;
  let codeLines: string[] = [];
  let pendingListItems: MarkdownBlockNode[][] | null = null;

  const flushList = (): void => {
    if (pendingListItems !== null && pendingListItems.length > 0) {
      blocks.push({
        kind: "list",
        ordered: false,
        start: 1,
        items: pendingListItems,
      });
      pendingListItems = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      flushList();
      if (inCode) {
        blocks.push({ kind: "code_block", language: codeLang, code: codeLines.join("\n") });
        inCode = false;
        codeLang = null;
        codeLines = [];
      } else {
        inCode = true;
        const lang = trimmed.slice(3).trim();
        codeLang = lang.length > 0 ? lang : null;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (!trimmed) {
      flushList();
      continue;
    }
    if (/^<\/?[a-zA-Z!]/.test(trimmed)) {
      flushList();
      blockedRawHtml += 1;
      blocks.push({
        kind: "paragraph",
        children: [{ kind: "text", text: `[contenu HTML/SVG neutralisé] ${trimmed}` }],
      });
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      flushList();
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? "#").length));
      blocks.push({
        kind: "heading",
        level,
        children: parseInlines(headingMatch[2] ?? ""),
      });
      continue;
    }
    if (trimmed.startsWith("- ")) {
      pendingListItems ??= [];
      pendingListItems.push([{ kind: "paragraph", children: parseInlines(trimmed.slice(2)) }]);
      continue;
    }
    flushList();
    if (trimmed.startsWith("> ")) {
      blocks.push({
        kind: "blockquote",
        children: [{ kind: "paragraph", children: parseInlines(trimmed.slice(2)) }],
      });
      continue;
    }
    blocks.push({ kind: "paragraph", children: parseInlines(trimmed) });
  }
  flushList();

  return {
    truncated: false,
    total_nodes: reportNodeCount(blocks),
    blocked_raw_html_count: blockedRawHtml,
    blocked_url_count: blockedUrls,
    blocks,
  };
}

export function isDemoQueryParamEnabled(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("demo");
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

function createServiceUnavailableError(): Error {
  return Object.assign(new Error("Service indisponible"), {
    code: "InternalFailure",
    retry_class: "after_backoff",
  });
}

function buildDemoQueryResult(operation: OperationName, request: GuiQueryInput): unknown {
  switch (operation) {
    case "ListProjects":
      return [M0_PROJECT];
    case "ListWorkspaces":
      return { items: [], next_cursor: null };
    case "ListConnectorAccounts":
      return { accounts: [], next_cursor: null };
    case "ListAssignments":
      return { assignments: [], next_cursor: null };
    case "BrowseResources":
    case "SearchResources":
      return { resources: [], next_cursor: null };
    case "GetSecretReferenceStatus":
      return { references: [], next_cursor: null };
    case "ListWorktrees":
      return { items: [], worktrees: [] };
    case "ListProviderProfiles":
      return { profiles: [], next_after_profile_id: null };
    case "GetDaemonStatus":
      return {
        mode: "ready",
        active_slots: 3,
        configured_limit: 5,
        hard_max_limit: 50,
        control_reserve: 1,
      };
    case "GetHealth":
      return { status: "healthy", mode: "ready", dead_letter_count: 0 };
    case "ReadGuardHealth":
      return { guard_mode: "broker_only", health_status: "healthy" };
    case "InspectRecovery":
      return { items: [], restore_requests: [], restore_imports: [], frozen_scopes: [] };
    case "ListMissions":
    case "ListGoals":
    case "ListRuns":
    case "ListWorkflows":
    case "ListReports":
    case "ListAlerts":
    case "ListAgents":
    case "ListProcesses":
    case "ListConversations":
    case "ListDecisions":
    case "ListDependencies":
    case "ListInvocations":
    case "ListGuidedTemplates":
    case "SearchSkills":
    case "SearchRoles":
    case "SearchAutomations":
    case "SearchConversations":
    case "SearchEvents":
    case "SearchKnowledge":
      return { items: [], next_cursor: null };
    default:
      return { operation, demo: true, fixture: true, payload: request.payload };
  }
}

export function createTauriTransportAdapter(options?: { demoMode?: boolean }): TransportAdapter {
  const resolveDemoAllowed = (): boolean => options?.demoMode ?? isDemoQueryParamEnabled();

  return {
    async executeQuery(operation: OperationName, request: GuiQueryInput): Promise<QueryResponse> {
      assertExposedGuiOperation(operation);
      const tauri = getTauriInternals();
      if (!tauri) {
        if (!resolveDemoAllowed()) {
          throw createServiceUnavailableError();
        }
        return {
          request_id: `demo-req-${operation}`,
          watermark: { stream_id: "00000000-0000-0000-0000-000000000001", sequence: 100000 },
          result: buildDemoQueryResult(operation, request),
        };
      }
      return tauri.invoke<QueryResponse>(operationToTauriCommand(operation), { input: request });
    },

    async submitCommand(
      operation: OperationName,
      request: GuiCommandInput,
    ): Promise<CommandReceipt> {
      assertExposedGuiOperation(operation);
      const tauri = getTauriInternals();
      if (!tauri) {
        if (!resolveDemoAllowed()) {
          throw createServiceUnavailableError();
        }
        return {
          receipt_id: `demo-rcpt-${request.command_id}`,
          command_id: request.command_id,
          accepted_at: "2026-11-17T09:00:00Z",
          aggregate_id: request.aggregate_id,
          new_revision: request.expected_revision + 1,
          operation_id: null,
          state: "accepted",
          event_cursor: {
            stream_id: "00000000-0000-0000-0000-000000000001",
            sequence: 100001,
          },
          result_ref: `demo:${operation}`,
        };
      }
      return tauri.invoke<CommandReceipt>(operationToTauriCommand(operation), { input: request });
    },

    async subscribeEvents(
      request: GuiSubscribeInput,
      onNotification: (notification: GuiStreamNotification) => void,
    ): Promise<StreamSubscription> {
      assertExposedGuiOperation("SubscribeEvents");
      const tauri = getTauriInternals();
      if (!tauri || typeof tauri.transformCallback !== "function") {
        if (!resolveDemoAllowed()) {
          throw createServiceUnavailableError();
        }
        const cursor: EventCursor = {
          stream_id: "00000000-0000-0000-0000-000000000001",
          sequence: 100000,
        };
        onNotification({
          kind: "snapshot_loaded",
          watermark: cursor,
          snapshot: { demo: true, fixture: true, project_id: request.project_id },
          resync_reason: null,
        });
        return {
          cursor,
          close: () => {},
        };
      }

      let closed = false;
      let explicitlyClosed = false;
      let nextExpectedIndex = 0;
      const pending = new Map<number, GuiStreamNotification>();

      const callbackId = tauri.transformCallback((envelope) => {
        if (closed) {
          return;
        }
        if (envelope.end) {
          closed = true;
          tauri.unregisterCallback?.(callbackId);
          if (!explicitlyClosed) {
            onNotification({
              kind: "disconnected",
              reason: "Flux d'événements interrompu par l'hôte.",
            });
          }
          return;
        }
        if (envelope.message === undefined) {
          return;
        }
        const idx = envelope.index ?? nextExpectedIndex;
        pending.set(idx, envelope.message);
        while (pending.has(nextExpectedIndex)) {
          const msg = pending.get(nextExpectedIndex);
          pending.delete(nextExpectedIndex);
          nextExpectedIndex += 1;
          if (msg) {
            onNotification(msg);
          }
        }
      }, false);

      const channel = {
        toJSON: (): string => `__CHANNEL__:${String(callbackId)}`,
      };

      try {
        const cursor = await tauri.invoke<EventCursor>("op_subscribe_events", {
          input: request,
          channel,
        });
        return {
          cursor,
          close: () => {
            if (!closed) {
              closed = true;
              explicitlyClosed = true;
              tauri.unregisterCallback?.(callbackId);
            }
          },
        };
      } catch (err) {
        closed = true;
        explicitlyClosed = true;
        tauri.unregisterCallback?.(callbackId);
        throw err;
      }
    },

    async renderMarkdownAst(markdown: string): Promise<MarkdownDocumentAst> {
      const tauri = getTauriInternals();
      if (!tauri) {
        return buildSafeFallbackMarkdownAst(markdown);
      }
      return tauri.invoke<MarkdownDocumentAst>("gui_render_markdown_ast", {
        input: { markdown },
      });
    },

    async listExposedOperations(): Promise<OperationName[]> {
      const tauri = getTauriInternals();
      if (!tauri) {
        return ["GetOverview", "ListAgents", "SearchEvents", "GetWorkspaceDiff", "AcquireTerminal"];
      }
      return tauri.invoke<OperationName[]>("gui_list_exposed_operations");
    },

    async completeNativeSecretImport(
      spec: NativeSecretImportSpec,
    ): Promise<NativeSecretImportOutcome> {
      const tauri = getTauriInternals();
      if (!tauri) {
        if (!resolveDemoAllowed()) {
          throw createServiceUnavailableError();
        }
        return {
          import_session_id: spec.import_session_id,
          secret_ref_id: spec.secret_ref_id,
          state: "no_interactive_channel",
          byte_length_accepted: 0,
        };
      }
      return tauri.invoke<NativeSecretImportOutcome>("gui_complete_native_secret_import", {
        input: spec,
      });
    },
    async openOAuthConsentUrl(url: string): Promise<void> {
      const tauri = getTauriInternals();
      if (tauri) await tauri.invoke<undefined>("gui_open_oauth_consent_url", { url });
    },
  };
}
