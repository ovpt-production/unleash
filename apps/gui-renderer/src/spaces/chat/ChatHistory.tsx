// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useState, type Ref } from "react";
import { Button } from "react-aria-components";
import { Icon } from "../../components/Icons";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../../ipc/types";
import { useIpcRead, type Reading } from "../../ipc/useIpcRead";
import { isRemoteRuntimeSession, QueryStateView } from "../shared";
import { CHAT_DATE, conversationLabel, conversationPage, relativeChatDate } from "./chatViews";
import { useSearchTerm } from "./useSearchTerm";

type ConversationPageData = ReturnType<typeof conversationPage>;

export type ChatHistoryPageState = {
  readonly term: string;
  readonly cursor: string;
  readonly stack: readonly (string | null)[];
};

export type ChatHistorySearchState = {
  readonly input: string;
  readonly page: ChatHistoryPageState | null;
};

export const EMPTY_HISTORY_SEARCH_STATE: ChatHistorySearchState = {
  input: "",
  page: null,
};

export function ChatHistory({
  id,
  transport,
  projectId,
  activeId,
  enabled,
  disabledReason = null,
  selectionLocked,
  canCreate = true,
  readOnlyReason,
  refresh,
  searchState,
  onSearchStateChange,
  onSelect,
  onNew,
  onClose,
  closeButtonRef,
}: {
  id: string;
  transport: TransportAdapter;
  projectId: string | null;
  activeId: string | null;
  enabled: boolean;
  disabledReason?: "demo" | "offline" | null;
  selectionLocked: boolean;
  canCreate?: boolean;
  readOnlyReason?: string;
  refresh: number;
  searchState?: ChatHistorySearchState;
  onSearchStateChange?: (next: ChatHistorySearchState) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose?: () => void;
  closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  const runtime = useRuntimeContext();
  const isRemote = isRemoteRuntimeSession(runtime);
  const isDemoDisabled = !enabled && disabledReason === "demo";
  const unavailableId = useId();
  const readOnlyHintId = useId();
  const [localSearch, setLocalSearch] = useState<ChatHistorySearchState>(
    EMPTY_HISTORY_SEARCH_STATE,
  );
  const currentSearch = searchState ?? localSearch;
  const input = currentSearch.input;
  const page = currentSearch.page;

  function updateSearch(next: ChatHistorySearchState) {
    if (onSearchStateChange) {
      onSearchStateChange(next);
    } else {
      setLocalSearch(next);
    }
  }

  const [attempt, setAttempt] = useState(0);
  const [cachedPage, setCachedPage] = useState<{
    projectId: string | null;
    data: ConversationPageData;
  } | null>(null);
  const term = useSearchTerm(input);
  const cursor = page?.term === term ? page.cursor : null;
  const cursorStack = page?.term === term ? page.stack : [];
  const debouncing = input.trim() !== term;

  const request = useMemo<GuiQueryInput | null>(
    () =>
      enabled && !debouncing
        ? {
            project_id: projectId,
            payload: {
              page_size: 24,
              ...(term ? { query: term } : {}),
              ...(cursor === null ? {} : { opaque_cursor: cursor }),
            },
          }
        : null,
    [enabled, debouncing, cursor, projectId, term],
  );
  const operation = term ? "SearchConversations" : "ListConversations";
  const reading = useIpcRead(transport, operation, request, conversationPage, attempt + refresh);

  useEffect(() => {
    if (reading.state === "ready") {
      setCachedPage({ projectId, data: reading.data });
    }
  }, [projectId, reading]);

  const staleData = cachedPage?.projectId === projectId ? cachedPage.data : null;
  const isUpdating = (debouncing || reading.state === "loading") && staleData !== null;
  const displayReading: Reading<ConversationPageData> = isUpdating
    ? { state: "ready", data: staleData }
    : reading;
  const nextCursor = reading.state === "ready" ? reading.data.next : null;

  return (
    <aside id={id} className="chat-history" aria-label="Conversations récentes">
      <div className="chat-history-header-actions">
        <Button
          className="chat-new-question"
          isDisabled={selectionLocked || !canCreate}
          {...(!canCreate ? { "aria-describedby": readOnlyHintId } : {})}
          onPress={onNew}
        >
          <Icon name="plus" /> Nouvelle question
        </Button>
        {onClose ? (
          <Button
            {...(closeButtonRef !== undefined ? { ref: closeButtonRef } : {})}
            className="chat-text-button chat-history-close"
            aria-label="Fermer l’historique"
            onPress={onClose}
          >
            <Icon name="close" />
          </Button>
        ) : null}
      </div>
      {!canCreate ? (
        <p id={readOnlyHintId} className="chat-muted chat-readonly-hint">
          {readOnlyReason ?? "Création désactivée en session de lecture seule."}
        </p>
      ) : null}
      <input
        aria-label="Rechercher une conversation"
        {...(!enabled ? { "aria-describedby": unavailableId, "data-unavailable": "true" } : {})}
        className="control-input"
        type="search"
        placeholder={
          enabled
            ? "Rechercher…"
            : isDemoDisabled
              ? "Recherche indisponible en mode démonstration"
              : "Recherche indisponible hors connexion"
        }
        value={input}
        disabled={!enabled}
        onChange={(event) => {
          updateSearch({ input: event.currentTarget.value, page: null });
        }}
      />
      <h2>Conversations récentes</h2>
      {isUpdating ? (
        <p className="chat-muted" role="status">
          Actualisation de la liste…
        </p>
      ) : null}
      {enabled ? (
        <>
          <QueryStateView
            reading={displayReading}
            emptyCheck={(value) =>
              value.rows.filter((row) => row.projectId === projectId).length === 0 &&
              value.next === null
            }
            emptyLabel={term ? "Aucun fil correspondant." : "Vos conversations apparaîtront ici."}
            loadingLabel="Recherche des conversations…"
            errorLabel="Impossible de charger les conversations."
            onRetry={() => {
              setAttempt((next) => next + 1);
            }}
          >
            {({ rows }) => {
              const visibleRows = rows.filter((row) => row.projectId === projectId);
              return visibleRows.length === 0 ? (
                <p className="chat-muted">
                  {term
                    ? "Aucun fil correspondant sur cette page."
                    : projectId === null
                      ? "Aucune conversation personnelle sur cette page."
                      : "Aucune conversation dans ce projet sur cette page."}
                </p>
              ) : (
                <ul className="chat-history-list" aria-busy={isUpdating || undefined}>
                  {visibleRows.map((row) => (
                    <li key={row.id}>
                      <Button
                        className="chat-history-row"
                        aria-pressed={row.id === activeId}
                        isDisabled={selectionLocked}
                        onPress={() => {
                          onSelect(row.id);
                        }}
                      >
                        <span>{conversationLabel(row)}</span>
                        {row.preview && row.preview !== conversationLabel(row) ? (
                          <span className="chat-history-preview">{row.preview}</span>
                        ) : null}
                        <time
                          dateTime={new Date(row.updatedAt).toISOString()}
                          title={CHAT_DATE.format(row.updatedAt)}
                        >
                          {relativeChatDate(row.updatedAt)}
                        </time>
                      </Button>
                    </li>
                  ))}
                </ul>
              );
            }}
          </QueryStateView>
          {cursorStack.length > 0 || cursor !== null || nextCursor !== null ? (
            <div className="chat-inline">
              {cursorStack.length > 0 ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    const previousCursor = cursorStack.at(-1) ?? null;
                    const remaining = cursorStack.slice(0, -1);
                    if (previousCursor === null) {
                      updateSearch({ input, page: null });
                    } else {
                      updateSearch({
                        input,
                        page: { term, cursor: previousCursor, stack: remaining },
                      });
                    }
                  }}
                >
                  Page précédente
                </Button>
              ) : null}
              {cursor !== null ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    updateSearch({ input, page: null });
                  }}
                >
                  Début
                </Button>
              ) : null}
              {nextCursor !== null ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    updateSearch({
                      input,
                      page: { term, cursor: nextCursor, stack: [...cursorStack, cursor] },
                    });
                  }}
                >
                  Conversations suivantes
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <p id={unavailableId} className="chat-muted">
          {isDemoDisabled
            ? "Historique indisponible dans l’aperçu en mode démonstration."
            : isRemote
              ? "L’historique s’ouvre dès que le service de l’espace est connecté."
              : "L’historique s’ouvre dès que le service local est connecté."}
        </p>
      )}
    </aside>
  );
}
