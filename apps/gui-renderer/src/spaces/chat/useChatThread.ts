// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TransportAdapter } from "../../ipc/types";
import type { Reading } from "../../ipc/useIpcRead";
import { conversationDetail, type AssistantTurn, type ChatMessage } from "./chatViews";
import { t } from "../../i18n";

export const CHAT_PAGE_SIZE = 40;
const POLL_DELAY_MS = 900;
const TAIL_CURSOR = "tail";
const TAIL_BEFORE_PREFIX = "tail_before_";

type ThreadRequest = { transport: TransportAdapter; projectId: string | null; threadId: string };
type ThreadDetail = Pick<
  ReturnType<typeof conversationDetail>,
  "conversation" | "messages" | "turns"
>;
type ThreadPage = { cursor: string | null; projection: ReturnType<typeof conversationDetail> };
type ThreadSnapshot = {
  mode: "tail" | "forward";
  pages: ThreadPage[];
  olderCursor: string | null;
  revision: number;
  detail: ThreadDetail;
};
type Checkpoint = { prefix: ThreadPage[]; anchor: ThreadPage };

export type ChatThreadState = {
  reading: Reading<ThreadDetail>;
  hasOlderPages: boolean;
  olderCursor: string | null;
  loadingOlderPages: boolean;
  olderPagesError: string | null;
  loadOlderPages: () => Promise<boolean>;
};

export function isGenerating(turn: AssistantTurn) {
  return turn.state === "queued" || turn.state === "running";
}

function isTailCursor(cursor: string | null): boolean {
  return cursor === null || cursor.startsWith(TAIL_BEFORE_PREFIX);
}

function combine(
  pages: ThreadPage[],
  conversation: ThreadDetail["conversation"],
  mode: "tail" | "forward",
  olderCursor: string | null,
): ThreadSnapshot {
  const messages = new Map<string, ChatMessage>();
  const turns = new Map<string, AssistantTurn>();
  for (const { projection } of pages) {
    for (const message of projection.messages) messages.set(message.id, message);
    for (const turn of projection.turns) turns.set(turn.id, turn);
  }
  return {
    mode,
    pages,
    olderCursor,
    revision: conversation.revision,
    detail: { conversation, messages: [...messages.values()], turns: [...turns.values()] },
  };
}

async function fetchConversationPage(
  request: ThreadRequest,
  cursor: string | null,
): Promise<ReturnType<typeof conversationDetail>> {
  const { result } = await request.transport.executeQuery("GetConversation", {
    project_id: request.projectId,
    payload: {
      conversation_id: request.threadId,
      page_size: CHAT_PAGE_SIZE,
      ...(cursor === null ? {} : { opaque_cursor: cursor }),
    },
  });
  const projection = conversationDetail(result);
  const { conversation } = projection;
  if (conversation.id !== request.threadId || conversation.projectId !== request.projectId) {
    throw new Error(t("ui.spaces.chat.useChatThread.la_projection_ne_correspond__e70110"));
  }
  return projection;
}

async function scanThread(
  request: ThreadRequest,
  isCurrent: () => boolean,
  checkpoint?: Checkpoint,
  initialPage?: ThreadPage,
): Promise<ThreadSnapshot | null | undefined> {
  const pages = [...(checkpoint?.prefix ?? [])];
  const seenCursors = new Set(pages.map(({ cursor }) => cursor));
  let cursor = checkpoint?.anchor.cursor ?? null;
  let revision: number | undefined;
  if (initialPage) {
    pages.push(initialPage);
    seenCursors.add(initialPage.cursor);
    revision = initialPage.projection.conversation.revision;
    cursor = initialPage.projection.next;
    if (cursor === null) {
      return combine(pages, initialPage.projection.conversation, "forward", null);
    }
  }
  while (isCurrent()) {
    if (seenCursors.has(cursor))
      throw new Error(t("ui.spaces.chat.useChatThread.le_curseur_de_la_conversatio_1fad1a"));
    seenCursors.add(cursor);
    const projection = await fetchConversationPage(request, cursor);
    const { conversation } = projection;
    if (revision === undefined) {
      const anchor = checkpoint?.anchor.projection;
      // These cursors page a chronological list. Appends before the cached
      // boundary can move it, so reuse the prefix only if its edge still matches.
      if (
        anchor &&
        (projection.messages[0]?.id !== anchor.messages[0]?.id ||
          conversation.revision < anchor.conversation.revision)
      ) {
        return null;
      }
      revision = conversation.revision;
    } else if (conversation.revision !== revision) {
      return null;
    }
    pages.push({ cursor, projection });
    cursor = projection.next;
    if (cursor === null) return combine(pages, conversation, "forward", null);
  }
}

async function readThread(
  request: ThreadRequest,
  isCurrent: () => boolean,
  getPrevious?: () => ThreadSnapshot | undefined,
): Promise<ThreadSnapshot | undefined> {
  const initialPrevious = getPrevious?.();
  // AUI-1054 : lecture directe de la fin du fil (1 requête) pour éviter de balayer toutes les pages.
  if (!initialPrevious || initialPrevious.mode === "tail") {
    try {
      const tailProjection = await fetchConversationPage(request, TAIL_CURSOR);
      if (!isCurrent()) return undefined;
      if (isTailCursor(tailProjection.next)) {
        const latestPrevious = getPrevious?.() ?? initialPrevious;
        if (
          latestPrevious &&
          latestPrevious.mode === "tail" &&
          latestPrevious.pages.length > 1 &&
          tailProjection.conversation.revision >= latestPrevious.revision
        ) {
          const olderPages = latestPrevious.pages.slice(0, -1);
          const previousTail = latestPrevious.pages[latestPrevious.pages.length - 1];
          const tailMessageIds = new Set(tailProjection.messages.map((message) => message.id));
          const displacedMessages = previousTail
            ? previousTail.projection.messages.filter((message) => !tailMessageIds.has(message.id))
            : [];
          const carryPages: ThreadPage[] =
            displacedMessages.length > 0 && previousTail
              ? [
                  ...olderPages,
                  {
                    cursor: previousTail.cursor,
                    projection: {
                      ...previousTail.projection,
                      messages: displacedMessages,
                      turns: [],
                    },
                  },
                ]
              : olderPages;
          const mergedPages: ThreadPage[] = [
            ...carryPages,
            { cursor: TAIL_CURSOR, projection: tailProjection },
          ];
          return combine(
            mergedPages,
            tailProjection.conversation,
            "tail",
            latestPrevious.olderCursor,
          );
        }
        return combine(
          [{ cursor: TAIL_CURSOR, projection: tailProjection }],
          tailProjection.conversation,
          "tail",
          tailProjection.next,
        );
      }
      // Le serveur/fixture a ignoré `tail` et renvoyé un curseur avant classique :
      // on réutilise directement cette première page sans relancer l'appel initial.
      const continued = await scanThread(request, isCurrent, undefined, {
        cursor: null,
        projection: tailProjection,
      });
      if (continued !== null) return continued;
    } catch {
      // Serveur ou fixture ne prenant pas en charge le curseur `tail` : repli avant classique.
    }
  }

  const previous = getPrevious?.() ?? initialPrevious;
  const activeIndex = previous?.pages.findIndex((page) => page.projection.turns.some(isGenerating));
  if (previous && activeIndex !== undefined && activeIndex > 0) {
    const anchor = previous.pages[activeIndex];
    if (anchor) {
      try {
        const result = await scanThread(request, isCurrent, {
          prefix: previous.pages.slice(0, activeIndex),
          anchor,
        });
        if (result !== null) return result;
      } catch {
        // A cursor rejected during a poll can be renewed from the first page.
      }
    }
  }
  // A revision change between consecutive pages invalidates their assembly.
  for (let scan = 0; scan < 3; scan++) {
    const result = await scanThread(request, isCurrent);
    if (result !== null) return result;
  }
  throw new Error(t("ui.spaces.chat.useChatThread.la_conversation_a_change_pen_3b79ff"));
}

export function useChatThread(
  transport: TransportAdapter,
  projectId: string | null,
  threadId: string | null,
  attempt: number,
): ChatThreadState {
  const request = useMemo(
    () => (threadId === null ? null : { transport, projectId, threadId }),
    [transport, projectId, threadId],
  );
  const [settled, setSettled] = useState<{
    request: ThreadRequest;
    attempt: number;
    result: Reading<ThreadDetail>;
    snapshot?: ThreadSnapshot;
  } | null>(null);
  const [loadingOlderPages, setLoadingOlderPages] = useState(false);
  const [olderPagesError, setOlderPagesError] = useState<string | null>(null);
  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const requestRef = useRef<ThreadRequest | null>(request);
  const attemptRef = useRef(attempt);
  requestRef.current = request;
  attemptRef.current = attempt;

  useEffect(() => {
    snapshotRef.current = null;
    setLoadingOlderPages(false);
    setOlderPagesError(null);
    if (request === null) return;
    let current = true;
    let timer: number | undefined;

    async function read(previous?: ThreadSnapshot) {
      if (request === null) return;
      try {
        const snapshot = await readThread(
          request,
          () => current,
          () => snapshotRef.current ?? previous,
        );
        if (!current || snapshot === undefined) return;
        const latest = snapshotRef.current;
        if (latest !== null && snapshot.revision < latest.revision) {
          if (latest.detail.turns.some(isGenerating)) {
            timer = window.setTimeout(
              () => void read(snapshotRef.current ?? latest),
              POLL_DELAY_MS,
            );
          }
          return;
        }
        snapshotRef.current = snapshot;
        const data = snapshot.detail;
        setSettled({ request, attempt, result: { state: "ready", data }, snapshot });
        if (data.turns.some(isGenerating)) {
          timer = window.setTimeout(
            () => void read(snapshotRef.current ?? snapshot),
            POLL_DELAY_MS,
          );
        }
      } catch (error) {
        if (!current) return;
        const code =
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined;
        setSettled((previous) => ({
          request,
          attempt,
          result: {
            state: "error",
            code,
            previousData: previous?.request === request ? latestThread(previous.result) : undefined,
          },
          ...(previous?.request === request && previous.snapshot
            ? { snapshot: previous.snapshot }
            : {}),
        }));
      }
    }

    void read();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [attempt, request]);

  const loadOlderPages = useCallback(async (): Promise<boolean> => {
    const activeRequest = requestRef.current;
    const currentSnapshot = snapshotRef.current;
    if (
      !activeRequest ||
      !currentSnapshot ||
      currentSnapshot.mode !== "tail" ||
      currentSnapshot.olderCursor === null ||
      loadingOlderPages
    ) {
      return false;
    }
    const targetAttempt = attemptRef.current;
    const cursorToLoad = currentSnapshot.olderCursor;
    setLoadingOlderPages(true);
    setOlderPagesError(null);
    try {
      const olderProjection = await fetchConversationPage(activeRequest, cursorToLoad);
      if (requestRef.current !== activeRequest || attemptRef.current !== targetAttempt) {
        return false;
      }
      const latestSnapshot = snapshotRef.current ?? currentSnapshot;
      // Préserver la cohérence de révision : si le fil a avancé pendant le chargement de l’historique,
      // ne jamais écraser un instantané plus récent par une révision antérieure.
      if (
        latestSnapshot.revision !== currentSnapshot.revision ||
        olderProjection.conversation.revision !== latestSnapshot.revision
      ) {
        const refreshed = await readThread(
          activeRequest,
          () => requestRef.current === activeRequest && attemptRef.current === targetAttempt,
          () => snapshotRef.current ?? latestSnapshot,
        );
        const currentAfterRefresh = snapshotRef.current ?? latestSnapshot;
        if (refreshed && refreshed.revision >= currentAfterRefresh.revision) {
          snapshotRef.current = refreshed;
          setSettled({
            request: activeRequest,
            attempt: targetAttempt,
            result: { state: "ready", data: refreshed.detail },
            snapshot: refreshed,
          });
          return true;
        }
        return false;
      }
      const merged = combine(
        [{ cursor: cursorToLoad, projection: olderProjection }, ...latestSnapshot.pages],
        latestSnapshot.detail.conversation,
        "tail",
        isTailCursor(olderProjection.next) ? olderProjection.next : null,
      );
      snapshotRef.current = merged;
      setSettled({
        request: activeRequest,
        attempt: targetAttempt,
        result: { state: "ready", data: merged.detail },
        snapshot: merged,
      });
      return true;
    } catch {
      if (requestRef.current === activeRequest && attemptRef.current === targetAttempt) {
        setOlderPagesError(t("ui.spaces.chat.useChatThread.impossible_de_charger_les_me_94a3bb"));
      }
      return false;
    } finally {
      if (requestRef.current === activeRequest && attemptRef.current === targetAttempt) {
        setLoadingOlderPages(false);
      }
    }
  }, [loadingOlderPages]);

  const isCurrentSettled = settled?.request === request && settled.attempt === attempt;
  const reading: Reading<ThreadDetail> = isCurrentSettled
    ? settled.result
    : {
        state: "loading",
        previousData: settled?.request === request ? latestThread(settled.result) : undefined,
      };
  const olderCursor =
    isCurrentSettled && settled.snapshot?.mode === "tail" ? settled.snapshot.olderCursor : null;
  const hasOlderPages = olderCursor !== null;

  return {
    reading,
    hasOlderPages,
    olderCursor,
    loadingOlderPages,
    olderPagesError,
    loadOlderPages,
  };
}

export function latestThread(reading: Reading<ThreadDetail>) {
  return reading.state === "ready" ? reading.data : reading.previousData;
}
