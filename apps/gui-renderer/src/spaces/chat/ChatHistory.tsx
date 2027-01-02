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
import { t, useI18n } from "../../i18n";
import { UiCheckbox } from "../../components/ui/UiCheckbox";

type ConversationPageData = ReturnType<typeof conversationPage>;

export type ChatHistoryPageState = {
  readonly term: string;
  readonly cursor: string;
  readonly stack: readonly (string | null)[];
  readonly allProjects?: boolean;
};

export type ChatHistorySearchState = {
  readonly input: string;
  readonly page: ChatHistoryPageState | null;
  readonly allProjects?: boolean;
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
  onSelectProject,
  onSelectConversation,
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
  onSelectProject?: (nextProjectId: string) => void;
  onSelectConversation?: (conversationId: string, targetProjectId: string | null) => void;
  onNew: () => void;
  onClose?: () => void;
  closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  useI18n();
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
  const [localAllProjects, setLocalAllProjects] = useState(false);
  const allProjectsMode =
    searchState !== undefined ? (searchState.allProjects ?? false) : localAllProjects;
  const [cachedPage, setCachedPage] = useState<{
    projectId: string | null;
    allProjects: boolean;
    data: ConversationPageData;
  } | null>(null);
  const term = useSearchTerm(input);
  const pageMatchesScope =
    page !== null && page.term === term && (page.allProjects ?? false) === allProjectsMode;
  const cursor = pageMatchesScope ? page.cursor : null;
  const cursorStack = pageMatchesScope ? page.stack : [];
  const debouncing = input.trim() !== term;
  const effectiveProjectScope = allProjectsMode ? null : projectId;

  const request = useMemo<GuiQueryInput | null>(
    () =>
      enabled && !debouncing
        ? {
            project_id: effectiveProjectScope,
            payload: {
              page_size: 24,
              ...(allProjectsMode ? { all_projects: true } : {}),
              ...(term ? { query: term } : {}),
              ...(cursor === null ? {} : { opaque_cursor: cursor }),
            },
          }
        : null,
    [allProjectsMode, cursor, debouncing, effectiveProjectScope, enabled, term],
  );
  const operation = term ? "SearchConversations" : "ListConversations";
  const reading = useIpcRead(transport, operation, request, conversationPage, attempt + refresh);

  useEffect(() => {
    if (reading.state === "ready") {
      setCachedPage({ projectId, allProjects: allProjectsMode, data: reading.data });
    }
  }, [allProjectsMode, projectId, reading]);

  const staleData =
    cachedPage?.projectId === projectId && cachedPage.allProjects === allProjectsMode
      ? cachedPage.data
      : null;
  const isUpdating = (debouncing || reading.state === "loading") && staleData !== null;
  const displayReading: Reading<ConversationPageData> = isUpdating
    ? { state: "ready", data: staleData }
    : reading;
  const rawNextCursor = reading.state === "ready" ? reading.data.next : null;
  const repeatedNextCursor =
    rawNextCursor !== null && (rawNextCursor === cursor || cursorStack.includes(rawNextCursor));
  const nextCursor = repeatedNextCursor ? null : rawNextCursor;

  return (
    <aside
      id={id}
      className="chat-history"
      aria-label={t("ui.spaces.ChatSpace.conversations_recentes_52d3a7")}
      data-testid="chat-history-nav-creation-desactivee-en-sessi"
    >
      <div className="chat-history-header-actions">
        <Button
          className="chat-new-question"
          isDisabled={selectionLocked || !canCreate}
          {...(!canCreate ? { "aria-describedby": readOnlyHintId } : {})}
          onPress={onNew}
          data-testid="chat-history-btn-nouvelle-question"
        >
          <Icon name="plus" /> {t("ui.spaces.ChatSpace.nouvelle_question_d06813")}{" "}
        </Button>
        {onClose ? (
          <Button
            {...(closeButtonRef !== undefined ? { ref: closeButtonRef } : {})}
            className="chat-text-button chat-history-close"
            aria-label={t("ui.spaces.ChatSpace.fermer_l_historique_19966f")}
            onPress={onClose}
            data-testid="chat-history-btn-fermer-l-historique"
          >
            <Icon name="close" />
          </Button>
        ) : null}
      </div>
      {!canCreate ? (
        <p id={readOnlyHintId} className="chat-muted chat-readonly-hint">
          {readOnlyReason ?? t("ui.spaces.chat.ChatHistory.creation_desactivee_en_sessi_fe4ac9")}
        </p>
      ) : null}
      <input
        aria-label={t("ui.spaces.chat.ChatHistory.rechercher_une_conversation_8c3706")}
        {...(!enabled ? { "aria-describedby": unavailableId, "data-unavailable": "true" } : {})}
        className="control-input"
        type="search"
        placeholder={
          enabled
            ? t("chat.history.searchPlaceholder")
            : isDemoDisabled
              ? t("ui.spaces.chat.ChatHistory.recherche_indisponible_en_mo_114e07")
              : t("ui.spaces.chat.ChatHistory.recherche_indisponible_hors__9b487d")
        }
        value={input}
        disabled={!enabled}
        onChange={(event) => {
          updateSearch({
            input: event.currentTarget.value,
            page: null,
            ...(allProjectsMode ? { allProjects: true } : {}),
          });
        }}
        data-testid="chat-history-input-creation-desactivee-en-sessi"
      />
      {enabled ? (
        <label className="space-checkbox chat-history-all-projects">
          <UiCheckbox
            data-testid="chat-history-all-projects-toggle"
            aria-label={t("m321.chat.historyAllProjectsAria")}
            checked={allProjectsMode}
            onChange={(event) => {
              const checked = event.currentTarget.checked;
              setLocalAllProjects(checked);
              updateSearch({
                input,
                page: null,
                ...(checked ? { allProjects: true } : {}),
              });
            }}
          />
          <span>{t("m321.chat.historyAllProjects")}</span>
        </label>
      ) : null}
      <h2>{t("ui.spaces.ChatSpace.conversations_recentes_52d3a7")}</h2>
      {isUpdating ? (
        <p
          className="chat-muted"
          role="status"
          data-testid="chat-history-alert-actualisation-de-la-liste"
        >
          {t("ui.spaces.chat.ChatHistory.actualisation_de_la_liste_293740")}{" "}
        </p>
      ) : null}
      {enabled ? (
        <>
          <QueryStateView
            reading={displayReading}
            emptyCheck={(value) =>
              (allProjectsMode
                ? value.rows
                : value.rows.filter((row) => row.projectId === projectId)
              ).length === 0 && value.next === null
            }
            emptyLabel={
              term
                ? t("ui.spaces.chat.ChatHistory.aucun_fil_correspondant_322a4b")
                : t("ui.spaces.chat.ChatHistory.vos_conversations_apparaitro_5f1cf8")
            }
            loadingLabel={t("ui.spaces.chat.ChatHistory.recherche_des_conversations_953157")}
            errorLabel={t("ui.spaces.chat.ChatHistory.impossible_de_charger_les_co_660dbe")}
            onRetry={() => {
              setAttempt((next) => next + 1);
            }}
            testId="chat-history-query-item-l209"
          >
            {({ rows }) => {
              const visibleRows = allProjectsMode
                ? rows
                : rows.filter((row) => row.projectId === projectId);
              return visibleRows.length === 0 ? (
                <p className="chat-muted">
                  {term
                    ? t("ui.spaces.chat.ChatHistory.aucun_fil_correspondant_sur__66f643")
                    : projectId === null
                      ? t("ui.spaces.chat.ChatHistory.aucune_conversation_personne_785643")
                      : t("ui.spaces.chat.ChatHistory.aucune_conversation_dans_ce__2283b0")}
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
                          if (onSelectConversation) {
                            onSelectConversation(row.id, row.projectId);
                            return;
                          }
                          if (
                            allProjectsMode &&
                            row.projectId &&
                            row.projectId !== projectId &&
                            onSelectProject
                          ) {
                            onSelectProject(row.projectId);
                          }
                          onSelect(row.id);
                        }}
                        data-testid="chat-history-btn-history-project-badge"
                      >
                        <span>{conversationLabel(row)}</span>
                        {allProjectsMode && row.projectId ? (
                          <span
                            className="badge chat-history-project-badge"
                            data-testid="chat-history-project-badge"
                          >
                            {t("m321.chat.historyProjectBadge", {
                              name: row.projectId.slice(0, 8),
                            })}
                          </span>
                        ) : null}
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
                      updateSearch({
                        input,
                        page: null,
                        ...(allProjectsMode ? { allProjects: true } : {}),
                      });
                    } else {
                      updateSearch({
                        input,
                        ...(allProjectsMode ? { allProjects: true } : {}),
                        page: {
                          term,
                          cursor: previousCursor,
                          stack: remaining,
                          ...(allProjectsMode ? { allProjects: true } : {}),
                        },
                      });
                    }
                  }}
                  data-testid="chat-history-btn-page-precedente"
                >
                  {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                </Button>
              ) : null}
              {cursor !== null ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    updateSearch({
                      input,
                      page: null,
                      ...(allProjectsMode ? { allProjects: true } : {}),
                    });
                  }}
                  data-testid="chat-history-btn-debut"
                >
                  {t("ui.components.workflows.workflowGraphModel.debut_f09553")}{" "}
                </Button>
              ) : null}
              {nextCursor !== null ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    if (nextCursor === cursor || cursorStack.includes(nextCursor)) return;
                    updateSearch({
                      input,
                      ...(allProjectsMode ? { allProjects: true } : {}),
                      page: {
                        term,
                        cursor: nextCursor,
                        stack: [...cursorStack, cursor],
                        ...(allProjectsMode ? { allProjects: true } : {}),
                      },
                    });
                  }}
                  data-testid="chat-history-btn-conversations-suivantes"
                >
                  {t("ui.spaces.chat.ChatHistory.conversations_suivantes_dd878e")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <p id={unavailableId} className="chat-muted">
          {isDemoDisabled
            ? t("ui.spaces.chat.ChatHistory.historique_indisponible_dans_42b6f7")
            : isRemote
              ? t("ui.spaces.chat.ChatHistory.l_historique_s_ouvre_des_que_4c1f54")
              : t("ui.spaces.chat.ChatHistory.l_historique_s_ouvre_des_que_6947cc")}
        </p>
      )}
    </aside>
  );
}
