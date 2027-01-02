// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useState } from "react";
import { getDateTimeFormatter } from "../i18n/formatters";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import type { MissionRow } from "../components/hierarchyData";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";
import { isOrchestrationCommandLocked } from "./useOrchestrationCommand";
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

type Conversation = {
  id: string;
  revision: number | null;
  title: string;
  createdAtMs: number | null;
  projectId: string | null;
  missionId: string | null;
  state: string;
};

type ConversationsPage = {
  readonly items: readonly Conversation[];
  readonly nextCursor: string | null;
};

type ReferenceOption = {
  readonly value: string;
  readonly label: string;
};

type ReferencesPage = {
  readonly items: readonly ReferenceOption[];
  readonly coverageStatus: string | null;
  readonly freshnessStatus: string | null;
  readonly limitations: readonly string[];
  readonly nextCursor: string | null;
};

const conversationDate = {
  format(value: Date | number): string {
    return getDateTimeFormatter("mission-conv-date", {
      dateStyle: "short",
      timeStyle: "medium",
    }).format(value);
  },
};

function conversationLabel(conversation: Conversation, index: number): string {
  if (conversation.title) return conversation.title;
  const date = conversation.createdAtMs === null ? null : new Date(conversation.createdAtMs);
  return date && Number.isFinite(date.getTime())
    ? t("ui.spaces.MissionExchanges.fil_du_p0_136fa3", { p0: conversationDate.format(date) })
    : t("ui.spaces.MissionExchanges.fil_p0_45b7b0", { p0: String(index + 1) });
}

function decodeConversationSummaryRecord(record: Record<string, unknown>): Conversation | null {
  const id = readOptionalString(record, "conversation_id");
  if (!id) {
    return null;
  }
  return {
    id,
    title: readString(record, "title").trim(),
    createdAtMs: readOptionalNumber(record, "created_at_ms"),
    projectId: readOptionalString(record, "project_id"),
    revision: readOptionalNumber(record, "revision"),
    missionId: readOptionalString(record, "mission_id"),
    state: readString(record, "state", "unknown"),
  };
}

// AUI-1041 : conserve next_cursor pour parcourir les pages suivantes de fils.
function decodeConversationsPage(value: unknown): ConversationsPage {
  const items = decodeRecordList(value, ["items", "conversations"]).flatMap((record) => {
    const parsed = decodeConversationSummaryRecord(record);
    return parsed ? [parsed] : [];
  });
  const rec = asOptionalRecord(value);
  return {
    items,
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

function decodeSingleConversationMeta(value: unknown): Conversation | null {
  const rec = asOptionalRecord(value);
  const meta = asOptionalRecord(rec?.conversation) ?? rec;
  return meta ? decodeConversationSummaryRecord(meta) : null;
}

// AUI-3099 / AUI-4557 : n’attribue le nom de la session courante qu’en cas de correspondance vérifiée
// avec l’identifiant acteur du lecteur ; distingue chaque auteur local uid:<n> et attribue aux auteurs UUID
// un repère stable indépendant de la page de messages chargée.
function decodeConversation(
  value: unknown,
  sessionUserLabel: string | null,
  currentActorId: string | null,
) {
  const overview = asRecord(value);
  const convRecord = asOptionalRecord(overview.conversation);
  const conversationId =
    readOptionalString(convRecord ?? overview, "conversation_id") ??
    readOptionalString(overview, "conversation_id");
  const rawRecords = decodeRecordList(overview, ["messages"]);
  return {
    conversationId,
    items: rawRecords.flatMap((record) => {
      const id = readOptionalString(record, "message_id");
      const authorRef = readOptionalString(record, "author")?.trim() || null;
      const uidMatch = authorRef ? /^uid:([0-9]+)$/.exec(authorRef) : null;
      let author: string;
      if (authorRef && currentActorId && authorRef === currentActorId && sessionUserLabel) {
        author = sessionUserLabel;
      } else if (uidMatch) {
        author = t("ui.spaces.MissionExchanges.utilisateur_local_p0_1e5a03", {
          p0: uidMatch[1] ?? "",
        });
      } else if (!authorRef) {
        author = "Participant";
      } else if (isValidUuid(authorRef)) {
        author = `Participant ${authorRef.slice(0, 8)}`;
      } else {
        author = authorRef;
      }
      return id
        ? [
            {
              id,
              body: readString(record, "body"),
              author,
              technicalAuthor: author === authorRef ? null : authorRef,
              visibleToN2: typeof record.visible_to_n2 === "boolean" ? record.visible_to_n2 : null,
              attachments: decodeRecordList(
                Array.isArray(record.attachments) ? record.attachments : [],
              ).flatMap((attachment) => {
                const target = readOptionalString(attachment, "id");
                return target
                  ? [{ target, kind: readString(attachment, "kind", "Référence") }]
                  : [];
              }),
            },
          ]
        : [];
    }),
    nextCursor: readOptionalString(overview, "next_cursor"),
  };
}

// AUI-1044 : conserve couverture, fraîcheur, limites et next_cursor de SearchKnowledge.
function decodeReferencesPage(value: unknown): ReferencesPage {
  const rec = asOptionalRecord(value);
  const items = decodeRecordList(value, ["items", "results", "entries"]).flatMap((record) => {
    const id = readOptionalString(record, "entry_id");
    return id ? [{ value: id, label: readString(record, "title", "Document") }] : [];
  });
  const limitations = Array.isArray(rec?.limitations)
    ? rec.limitations.filter(
        (item): item is string => typeof item === "string" && item.trim() !== "",
      )
    : [];
  return {
    items,
    coverageStatus: rec ? readOptionalString(rec, "coverage_status") : null,
    freshnessStatus: rec ? readOptionalString(rec, "freshness_status") : null,
    limitations,
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

function pushUrlParamsState(updates: Readonly<Record<string, string | null>>): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(updates)) {
      if (value) {
        params.set(key, value);
      } else {
        params.delete(key);
      }
    }
    const search = params.toString();
    window.history.pushState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
  } catch {
    // Ignore hors navigateur
  }
}

function MissionMessageList({
  transport,
  projectId,
  conversation,
  attempt,
  refresh,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  conversation: Conversation;
  attempt: number;
  refresh: () => void;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const currentActorId = runtime.remoteSession?.actor_label?.trim() || null;
  const sessionUserLabel =
    runtime.remoteSession?.display_name?.trim() ||
    runtime.remoteSession?.actor_label?.trim() ||
    null;
  // AUI-1046 : reprend le repère de page de messages depuis l’URL et le maintient synchronisé.
  const [pages, setPages] = useState<string[]>(() => {
    const fromUrl = readUrlSearchParam("msgCursor");
    return fromUrl ? [fromUrl] : [];
  });
  const cursor = pages.at(-1) ?? null;
  useUrlSearchParamSync({ msgCursor: cursor });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const fromUrl = readUrlSearchParam("msgCursor");
      setPages(fromUrl ? [fromUrl] : []);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const request = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: {
        conversation_id: conversation.id,
        page_size: 40,
        ...(cursor ? { opaque_cursor: cursor } : {}),
      },
    }),
    [conversation.id, cursor, projectId],
  );
  const decodeMessages = useMemo(
    () => (value: unknown) => decodeConversation(value, sessionUserLabel, currentActorId),
    [currentActorId, sessionUserLabel],
  );
  const reading = useIpcRead(transport, "GetConversation", request, decodeMessages, attempt);
  const conversationMismatch =
    reading.state === "ready" &&
    reading.data.conversationId !== null &&
    reading.data.conversationId !== conversation.id;
  const effectiveReading = useMemo(
    () =>
      conversationMismatch
        ? ({
            state: "error",
            message: t("ui.spaces.MissionExchanges.fil_retourne_incoherent"),
            code: "ConversationMismatch",
            reasonCode: null,
            retryClass: "never",
          } as const)
        : reading,
    [conversationMismatch, reading],
  );
  const nextCursor = effectiveReading.state === "ready" ? effectiveReading.data.nextCursor : null;

  return (
    <>
      <QueryStateView
        reading={effectiveReading}
        emptyCheck={(data) => data.items.length === 0}
        emptyLabel={t("ui.spaces.MissionExchanges.ce_fil_ne_contient_encore_au_e30858")}
        errorLabel={t("ui.spaces.MissionExchanges.impossible_de_charger_ce_fil_cbf53b")}
        onRetry={refresh}
        testId="mission-exchanges-query-item-l268"
      >
        {(data) => (
          <ul className="mission-message-list">
            {data.items.map((message) => (
              <li key={message.id}>
                <strong>{message.author}</strong>
                <p>{message.body}</p>
                {message.attachments.length > 0 ? (
                  <UiDisclosure className="ovpt-disclosure space-muted">
                    <UiDisclosureSummary data-testid="mission-exchanges-disclosure-references-du-message">
                      {t("ui.spaces.MissionExchanges.references_du_message_8c26bc")}
                    </UiDisclosureSummary>
                    <ul>
                      {message.attachments.map(({ target, kind }, index) => (
                        <li key={`${target}-${String(index)}`}>
                          {kind} · {target}
                        </li>
                      ))}
                    </ul>
                  </UiDisclosure>
                ) : null}
                {message.visibleToN2 !== null || message.technicalAuthor ? (
                  <UiDisclosure className="ovpt-disclosure space-muted">
                    <UiDisclosureSummary data-testid="mission-exchanges-disclosure-details-du-message">
                      {message.technicalAuthor
                        ? t("ui.spaces.MissionExchanges.details_du_message_0581ab")
                        : t("ui.spaces.MissionExchanges.visibilite_du_message_ee13ff")}
                    </UiDisclosureSummary>
                    {message.visibleToN2 !== null ? (
                      <p>
                        {message.visibleToN2
                          ? "Visible par la direction de mission"
                          : t("ui.spaces.MissionExchanges.visibilite_limitee_a_l_audie_7664a1")}
                      </p>
                    ) : null}
                    {message.technicalAuthor ? (
                      <p>
                        {t("ui.spaces.MissionExchanges.identifiant_de_l_auteur_b26366")}{" "}
                        <code>{message.technicalAuthor}</code>
                      </p>
                    ) : null}
                  </UiDisclosure>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </QueryStateView>
      {/* AUI-1045 : pagination hors QueryStateView afin que Page précédente reste accessible même en erreur. */}
      {pages.length > 0 || nextCursor ? (
        <div className="space-actions">
          <Button
            className="control-button"
            isDisabled={pages.length === 0}
            onPress={() => {
              const nextPages = pages.slice(0, -1);
              setPages(nextPages);
              pushUrlParamsState({ msgCursor: nextPages.at(-1) ?? null });
            }}
            data-testid="mission-exchanges-btn-page-precedente"
          >
            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={!nextCursor}
            onPress={() => {
              if (!nextCursor) {
                return;
              }
              const nextPages = [...pages, nextCursor];
              setPages(nextPages);
              pushUrlParamsState({ msgCursor: nextCursor });
            }}
            data-testid="mission-exchanges-btn-page-suivante"
          >
            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function MissionExchanges({
  transport,
  projectId,
  mission,
  daemonReady,
  missionLoading,
  command,
  attempt,
  refresh,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  mission: MissionRow | null;
  daemonReady: boolean;
  missionLoading: boolean;
  command: ReturnType<typeof useSpaceCommand>;
  attempt: number;
  refresh: () => void;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  // AUI-3100 : distingue une cible URL initiale (posée avant l’arrivée de mission) d’un choix local.
  const [selection, setSelection] = useState<{
    missionId: string | null;
    conversationId: string | null;
    pendingFromUrl?: boolean;
  } | null>(() => {
    const convFromUrl = readUrlSearchParam("conversation");
    return convFromUrl
      ? {
          missionId: mission?.id ?? null,
          conversationId: convFromUrl,
          pendingFromUrl: mission === null,
        }
      : null;
  });

  const [showReferences, setShowReferences] = useState(false);
  const [referencesAttempt, setReferencesAttempt] = useState(0);
  const [directConvRetry, setDirectConvRetry] = useState(0);
  const [extraReferences, setExtraReferences] = useState<{
    readonly scopeKey: string;
    readonly items: readonly ReferenceOption[];
    readonly nextCursor: string | null;
    readonly loading: boolean;
    readonly error: boolean;
  } | null>(null);
  const [extraConversations, setExtraConversations] = useState<{
    readonly scopeKey: string;
    readonly items: readonly Conversation[];
    readonly nextCursor: string | null;
    readonly loading: boolean;
    readonly error: boolean;
  } | null>(null);

  const [drafts, setDrafts] = useState<ReadonlyMap<string, { body: string; citation: string }>>(
    () => new Map(),
  );
  const [submitted, setSubmitted] = useState<{
    id: string;
    missionId: string | null;
    draftKey: string;
    body: string;
    citation: string;
    opensConversation: boolean;
  } | null>(null);

  const missionId = mission?.id ?? null;

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const convFromUrl = readUrlSearchParam("conversation");
      setSelection(
        convFromUrl
          ? { missionId, conversationId: convFromUrl, pendingFromUrl: missionId === null }
          : null,
      );
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, [missionId]);

  // AUI-3100 : rattache la conversation URL à la mission dès qu’elle arrive.
  useEffect(() => {
    if (!missionId || !selection?.pendingFromUrl || selection.missionId !== null) {
      return;
    }
    setSelection({
      missionId,
      conversationId: selection.conversationId,
      pendingFromUrl: false,
    });
  }, [missionId, selection]);

  const request = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && !missionLoading
        ? { project_id: projectId, payload: missionId ? { mission_id: missionId } : {} }
        : null,
    [daemonReady, missionId, missionLoading, projectId],
  );
  const convScopeKey = `${projectId ?? ""}|${missionId ?? ""}|${String(attempt)}`;
  const refScopeKey = `${projectId ?? ""}|${String(attempt)}|${String(referencesAttempt)}`;

  const referenceRequest = useMemo<GuiQueryInput | null>(
    () =>
      showReferences && daemonReady && projectId ? { project_id: projectId, payload: {} } : null,
    [daemonReady, projectId, showReferences],
  );
  const reads = useIpcRead(
    transport,
    "ListConversations",
    request,
    decodeConversationsPage,
    attempt,
  );
  const references = useIpcRead(
    transport,
    "SearchKnowledge",
    referenceRequest,
    decodeReferencesPage,
    attempt + referencesAttempt,
  );

  const pageOneConversations = useMemo(
    () => (reads.state === "ready" ? reads.data.items : (reads.previousData?.items ?? [])),
    [reads],
  );
  const scopedExtraConvs =
    extraConversations?.scopeKey === convScopeKey ? extraConversations : null;
  const rawConversations = useMemo(() => {
    const merged = new Map<string, Conversation>();
    for (const item of pageOneConversations) {
      merged.set(item.id, item);
    }
    for (const item of scopedExtraConvs?.items ?? []) {
      merged.set(item.id, item);
    }
    return [...merged.values()];
  }, [pageOneConversations, scopedExtraConvs]);

  const conversationsNextCursor =
    scopedExtraConvs !== null
      ? scopedExtraConvs.nextCursor
      : reads.state === "ready"
        ? reads.data.nextCursor
        : null;

  const currentSelection =
    selection &&
    (selection.missionId === missionId ||
      (selection.pendingFromUrl === true && selection.missionId === null))
      ? selection
      : null;
  const newConversation = !readOnlySession && currentSelection?.conversationId === null;
  const requestedConversationId =
    !newConversation && currentSelection?.conversationId ? currentSelection.conversationId : null;

  const baseConversations = rawConversations.filter(
    (item) => !missionId || item.missionId === missionId,
  );

  // AUI-3100 / AUI-1041 : si un fil explicite est absent des pages chargées, tente GetConversation avant de conclure introuvable.
  const needsDirectLookup = Boolean(
    daemonReady &&
    !missionLoading &&
    requestedConversationId &&
    reads.state === "ready" &&
    !baseConversations.some((item) => item.id === requestedConversationId),
  );
  const directConvRequest = useMemo<GuiQueryInput | null>(
    () =>
      needsDirectLookup && requestedConversationId
        ? {
            project_id: projectId,
            payload: { conversation_id: requestedConversationId, page_size: 1 },
          }
        : null,
    [needsDirectLookup, projectId, requestedConversationId],
  );
  const directConvRead = useIpcRead(
    transport,
    "GetConversation",
    directConvRequest,
    decodeSingleConversationMeta,
    attempt + directConvRetry,
  );
  const directMatchedConversation =
    needsDirectLookup &&
    directConvRead.state === "ready" &&
    directConvRead.data &&
    directConvRead.data.id === requestedConversationId &&
    (!missionId || directConvRead.data.missionId === missionId)
      ? directConvRead.data
      : null;

  const conversations = useMemo(() => {
    if (
      directMatchedConversation &&
      !baseConversations.some((item) => item.id === directMatchedConversation.id)
    ) {
      return [directMatchedConversation, ...baseConversations];
    }
    return baseConversations;
  }, [baseConversations, directMatchedConversation]);

  // AUI-4556 : distinguer erreur de lecture directe, fil hors mission et absence confirmée.
  const directLookupError = needsDirectLookup && directConvRead.state === "error";
  const directWrongMission = Boolean(
    needsDirectLookup &&
    directConvRead.state === "ready" &&
    directConvRead.data &&
    ((missionId && directConvRead.data.missionId !== missionId) ||
      directConvRead.data.id !== requestedConversationId),
  );
  const missingRequestedConversation =
    needsDirectLookup && directConvRead.state === "ready" && !directConvRead.data;
  const hasDirectConversationIssue =
    directLookupError || directWrongMission || missingRequestedConversation;

  const active = newConversation
    ? null
    : requestedConversationId
      ? (conversations.find((item) => item.id === requestedConversationId) ?? null)
      : (conversations.find((item) => item.missionId === missionId) ?? conversations[0] ?? null);

  useUrlSearchParamSync({
    conversation: newConversation ? null : (active?.id ?? requestedConversationId ?? null),
  });

  const isArchived = active?.state === "archived";
  const draftKey = active?.id ?? `new-${mission?.id ?? projectId ?? "none"}`;
  const draft = drafts.get(draftKey) ?? { body: "", citation: "" };
  const draftBody = draft.body.trim();
  // AUI-1042 / AUI-1043 : masque le compositeur si lecteur ou fil archivé.
  const scopeReady = Boolean(
    !readOnlySession &&
    !isArchived &&
    daemonReady &&
    projectId &&
    (active || (newConversation && mission)),
  );
  const canSend =
    scopeReady &&
    reads.state === "ready" &&
    (active ? active.revision !== null && active.state !== "archived" : true) &&
    draftBody.length > 0 &&
    !isOrchestrationCommandLocked(command.state);

  const loadMoreConversations = useCallback(async () => {
    if (!conversationsNextCursor || !daemonReady || missionLoading) {
      return;
    }
    const existing = extraConversations?.scopeKey === convScopeKey ? extraConversations.items : [];
    setExtraConversations({
      scopeKey: convScopeKey,
      items: existing,
      nextCursor: conversationsNextCursor,
      loading: true,
      error: false,
    });
    try {
      const response = await transport.executeQuery("ListConversations", {
        project_id: projectId,
        payload: {
          ...(missionId ? { mission_id: missionId } : {}),
          opaque_cursor: conversationsNextCursor,
        },
      });
      const page = decodeConversationsPage(response.result);
      setExtraConversations((prev) => {
        if (prev && prev.scopeKey !== convScopeKey) {
          return prev;
        }
        return {
          scopeKey: convScopeKey,
          items: [...existing, ...page.items],
          nextCursor: page.nextCursor,
          loading: false,
          error: false,
        };
      });
    } catch {
      setExtraConversations({
        scopeKey: convScopeKey,
        items: existing,
        nextCursor: conversationsNextCursor,
        loading: false,
        error: true,
      });
    }
  }, [
    convScopeKey,
    conversationsNextCursor,
    daemonReady,
    extraConversations,
    missionId,
    missionLoading,
    projectId,
    transport,
  ]);

  const scopedExtraRefs = extraReferences?.scopeKey === refScopeKey ? extraReferences : null;
  const referenceOptions = useMemo(() => {
    const base = references.state === "ready" ? references.data.items : [];
    const merged = new Map<string, ReferenceOption>();
    for (const item of base) {
      merged.set(item.value, item);
    }
    for (const item of scopedExtraRefs?.items ?? []) {
      merged.set(item.value, item);
    }
    return [...merged.values()];
  }, [references, scopedExtraRefs]);
  const referencesNextCursor =
    scopedExtraRefs !== null
      ? scopedExtraRefs.nextCursor
      : references.state === "ready"
        ? references.data.nextCursor
        : null;

  const loadMoreReferences = useCallback(async () => {
    if (!referencesNextCursor || !daemonReady || !projectId) {
      return;
    }
    const existing = extraReferences?.scopeKey === refScopeKey ? extraReferences.items : [];
    setExtraReferences({
      scopeKey: refScopeKey,
      items: existing,
      nextCursor: referencesNextCursor,
      loading: true,
      error: false,
    });
    try {
      const response = await transport.executeQuery("SearchKnowledge", {
        project_id: projectId,
        payload: { opaque_cursor: referencesNextCursor },
      });
      const page = decodeReferencesPage(response.result);
      setExtraReferences((prev) => {
        if (prev && prev.scopeKey !== refScopeKey) {
          return prev;
        }
        return {
          scopeKey: refScopeKey,
          items: [...existing, ...page.items],
          nextCursor: page.nextCursor,
          loading: false,
          error: false,
        };
      });
    } catch {
      setExtraReferences({
        scopeKey: refScopeKey,
        items: existing,
        nextCursor: referencesNextCursor,
        loading: false,
        error: true,
      });
    }
  }, [daemonReady, extraReferences, projectId, refScopeKey, referencesNextCursor, transport]);

  useEffect(() => {
    const state = command.state;
    if (
      !submitted ||
      state.kind !== "receipt" ||
      state.operation !== "SendHumanMessage" ||
      state.command.aggregate_id !== submitted.id ||
      state.command.payload.body !== submitted.body.trim()
    )
      return;
    if (state.receipt.state === "completed" || state.receipt.state === "accepted") {
      setDrafts((previous) => {
        const saved = previous.get(submitted.draftKey);
        if (saved?.body === submitted.body && saved.citation === submitted.citation) {
          const next = new Map(previous);
          next.set(submitted.draftKey, { body: "", citation: "" });
          return next;
        }
        return previous;
      });
      if (submitted.opensConversation && submitted.missionId === missionId && newConversation) {
        pushUrlParamsState({ conversation: submitted.id, msgCursor: null });
        setSelection({ missionId, conversationId: submitted.id });
      }
    }
    setSubmitted(null);
  }, [command.state, missionId, newConversation, submitted]);

  function sendMessage() {
    if (!canSend || !projectId) return;
    const id = active?.id ?? newUuid();
    setSubmitted({ id, missionId, draftKey, ...draft, opensConversation: !active });
    void command.submit("SendHumanMessage", {
      projectId,
      aggregateId: id,
      expectedRevision: active?.revision ?? 0,
      payload: {
        body: draftBody,
        citations: draft.citation.trim() ? [draft.citation.trim()] : [],
        ...(!active && mission ? { mission_id: mission.id } : {}),
      },
    });
  }

  return (
    <section
      className="space-subcard space-stack"
      aria-label={t("ui.spaces.MissionExchanges.echanges_de_mission_7594d4")}
    >
      <div className="panel-header orchestration-header">
        <h3>{t("ui.spaces.MissionExchanges.echanges_79c1bb")}</h3>
        {!readOnlySession ? (
          <Button
            className="control-button"
            isDisabled={!projectId || !mission}
            onPress={() => {
              pushUrlParamsState({ conversation: null, msgCursor: null });
              setSelection(newConversation ? null : { missionId, conversationId: null });
            }}
            data-testid="mission-exchanges-btn-choisir-un-fil-existant"
          >
            {newConversation
              ? t("ui.spaces.MissionExchanges.choisir_un_fil_existant_f21b26")
              : t("ui.spaces.MissionExchanges.commencer_un_fil")}
          </Button>
        ) : (
          <span
            className="badge badge-unknown"
            data-testid="mission-exchanges-badge-connection-read-only"
          >
            {t("topbar.connectionReadOnly")}
          </span>
        )}
      </div>
      {daemonReady ? (
        <QueryStateView
          reading={reads}
          emptyCheck={() => conversations.length === 0 && !hasDirectConversationIssue}
          emptyLabel={
            newConversation
              ? "Le premier message ouvre le fil."
              : mission && projectId && !readOnlySession
                ? t("ui.spaces.MissionExchanges.aucune_conversation_ouverte__b634a7")
                : t("ui.spaces.MissionExchanges.aucune_conversation_disponib_46f446")
          }
          errorLabel={t("ui.spaces.MissionExchanges.impossible_de_lire_les_conve_61de40")}
          onRetry={refresh}
          testId="mission-exchanges-query-item-l792"
        >
          {() =>
            newConversation ? null : (
              <div className="space-stack">
                {directLookupError ? (
                  <div
                    className="space-error-box"
                    role="alert"
                    data-testid="direct-conversation-error"
                  >
                    <span>
                      {t("ui.spaces.MissionExchanges.impossible_de_relire_le_fil__6e3831")}{" "}
                      <code className="mono">{requestedConversationId}</code>
                      {t("ui.spaces.MissionExchanges.pour_le_moment_5642f6")}{" "}
                    </span>
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        onPress={() => {
                          setDirectConvRetry((n) => n + 1);
                        }}
                        data-testid="mission-exchanges-btn-reessayer-la-lecture"
                      >
                        {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
                      </Button>
                      <Button
                        className="control-button"
                        onPress={() => {
                          pushUrlParamsState({ conversation: null, msgCursor: null });
                          setSelection(null);
                        }}
                        data-testid="mission-exchanges-btn-ouvrir-un-autre-fil"
                      >
                        {t("ui.spaces.MissionExchanges.ouvrir_un_autre_fil_33d626")}{" "}
                      </Button>
                    </div>
                  </div>
                ) : directWrongMission ? (
                  <div
                    className="space-warning-box"
                    role="alert"
                    data-testid="direct-conversation-wrong-mission"
                  >
                    <span>
                      {t("ui.spaces.MissionExchanges.le_fil_demande_7a7992")}
                      <code className="mono">{requestedConversationId}</code>
                      {t("ui.spaces.MissionExchanges.appartient_a_une_autre_missi_cd9f54")}{" "}
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        pushUrlParamsState({ conversation: null, msgCursor: null });
                        setSelection(null);
                      }}
                      data-testid="mission-exchanges-btn-ouvrir-un-autre-fil-2"
                    >
                      {t("ui.spaces.MissionExchanges.ouvrir_un_autre_fil_33d626")}{" "}
                    </Button>
                  </div>
                ) : missingRequestedConversation ? (
                  <div
                    className="space-error-box"
                    role="alert"
                    data-testid="mission-exchanges-alert-item-l861"
                  >
                    <span>
                      {t("ui.spaces.MissionExchanges.le_fil_demande_7a7992")}
                      <code className="mono">{requestedConversationId}</code>
                      {t("ui.spaces.MissionDependencies.est_introuvable_dans_cette_m_e38036")}{" "}
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        pushUrlParamsState({ conversation: null, msgCursor: null });
                        setSelection(null);
                      }}
                      data-testid="mission-exchanges-btn-ouvrir-un-autre-fil-3"
                    >
                      {t("ui.spaces.MissionExchanges.ouvrir_un_autre_fil_33d626")}{" "}
                    </Button>
                  </div>
                ) : null}
                {needsDirectLookup && directConvRead.state === "loading" ? (
                  <p
                    role="status"
                    className="space-muted"
                    data-testid="mission-exchanges-alert-recherche-du-fil-demande"
                  >
                    {t("ui.spaces.MissionExchanges.recherche_du_fil_demande_78eed9")}{" "}
                  </p>
                ) : null}
                {conversations.length > 0 ? (
                  <SmartField
                    className="mission-thread-field"
                    label="Conversation"
                    placeholder={t("ui.spaces.MissionExchanges.rechercher_un_fil_392880")}
                    value={active?.id ?? ""}
                    options={conversations.map((item, index) => {
                      const scopeDesc =
                        item.missionId === mission?.id
                          ? "Mission sélectionnée"
                          : item.missionId
                            ? "Autre mission"
                            : "Projet";
                      return {
                        value: item.id,
                        label: conversationLabel(item, index),
                        description:
                          item.state === "archived" ? `${scopeDesc} · Archivé` : scopeDesc,
                      };
                    })}
                    onValueChange={(id) => {
                      // AUI-4555 : effacer le curseur de messages dans la même mise à jour URL lors d’un changement de fil.
                      pushUrlParamsState({ conversation: id || null, msgCursor: null });
                      setSelection(id ? { missionId, conversationId: id } : null);
                    }}
                    testId="mission-exchanges-field-conversation"
                  />
                ) : null}
                {conversationsNextCursor ? (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      isPending={scopedExtraConvs?.loading === true}
                      isDisabled={scopedExtraConvs?.loading === true}
                      onPress={() => {
                        void loadMoreConversations();
                      }}
                      data-testid="mission-exchanges-btn-charger-plus-de-fils"
                    >
                      {t("ui.spaces.MissionExchanges.charger_plus_de_fils_b1bce8")}{" "}
                    </Button>
                    {scopedExtraConvs?.error ? (
                      <span
                        role="alert"
                        className="space-muted"
                        data-testid="mission-exchanges-alert-impossible-de-charger-les-fi"
                      >
                        {t("ui.spaces.MissionExchanges.impossible_de_charger_les_fi_37807d")}{" "}
                      </span>
                    ) : (
                      <span className="space-muted">
                        {t("ui.spaces.MissionExchanges.liste_partielle_c874de")}
                        {String(conversations.length)}{" "}
                        {t("ui.spaces.MissionExchanges.fils_charges_7fb95d")}{" "}
                      </span>
                    )}
                  </div>
                ) : null}
              </div>
            )
          }
        </QueryStateView>
      ) : (
        <p
          className="space-empty-note"
          data-testid="mission-exchanges-view-connectez-le-service-pour-co"
        >
          {t("ui.spaces.MissionExchanges.connectez_le_service_pour_co_cac7d7")}
        </p>
      )}
      {active ? (
        <MissionMessageList
          key={active.id}
          transport={transport}
          projectId={projectId ?? active.projectId}
          conversation={active}
          attempt={attempt}
          refresh={refresh}
        />
      ) : null}
      {isArchived ? (
        <div
          className="space-warning-box"
          role="status"
          data-testid="mission-exchanges-alert-commencer-un-nouveau-fil"
        >
          <span>{t("ui.spaces.MissionExchanges.ce_fil_est_archive_et_ne_peu_de912c")}</span>
          {!readOnlySession && projectId && mission ? (
            <Button
              className="control-button"
              onPress={() => {
                pushUrlParamsState({ conversation: null, msgCursor: null });
                setSelection({ missionId, conversationId: null });
              }}
              data-testid="mission-exchanges-btn-commencer-un-nouveau-fil"
            >
              {t("ui.spaces.MissionExchanges.commencer_un_nouveau_fil_7df9b2")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      {readOnlySession && active ? (
        <p className="space-muted">
          {t("ui.spaces.MissionExchanges.session_en_lecture_seule_con_d166f8")}{" "}
        </p>
      ) : null}
      {scopeReady ? (
        <form
          className="space-form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            sendMessage();
          }}
          data-testid="mission-exchanges-form-item-l976"
        >
          <label className="space-field">
            <span>{t("ui.spaces.MissionExchanges.message_68f414")}</span>
            <textarea
              className="control-input"
              aria-label={t("ui.spaces.MissionExchanges.message_humain_a775db")}
              rows={3}
              value={draft.body}
              onChange={(event) => {
                const body = event.currentTarget.value;
                setDrafts((previous) => {
                  const next = new Map(previous);
                  next.set(draftKey, { ...draft, body });
                  return next;
                });
              }}
              data-testid="mission-exchanges-input-message-humain"
            />
          </label>
          <UiDisclosure
            className="ovpt-disclosure space-muted"
            onToggle={(event) => {
              setShowReferences(event.currentTarget.open);
            }}
          >
            <UiDisclosureSummary data-testid="mission-exchanges-disclosure-ajouter-une-reference">
              {t("ui.spaces.ChatSpace.ajouter_une_reference_ccaa72")}
            </UiDisclosureSummary>
            {references.state === "loading" ? (
              <p
                role="status"
                className="space-muted"
                data-testid="mission-exchanges-alert-recherche-des-references-en"
              >
                {t("ui.spaces.MissionExchanges.recherche_des_references_en__7b8848")}{" "}
              </p>
            ) : null}
            {references.state === "error" ? (
              <div
                className="space-error-box space-mb-2"
                role="alert"
                data-testid="mission-exchanges-alert-item-l1013"
              >
                <span>{t("ui.spaces.MissionExchanges.impossible_de_charger_les_re_b87621")}</span>
                <Button
                  className="control-button"
                  onPress={() => {
                    setReferencesAttempt((n) => n + 1);
                  }}
                  data-testid="mission-exchanges-btn-retry"
                >
                  {t("errorBoundary.retry")}{" "}
                </Button>
              </div>
            ) : null}
            {references.state === "ready" &&
            ((references.data.coverageStatus && references.data.coverageStatus !== "complete") ||
              references.data.limitations.length > 0 ||
              referencesNextCursor !== null) ? (
              <p
                className="space-muted"
                role="status"
                data-testid="mission-exchanges-alert-couverture-des-references-pa"
              >
                {t("ui.spaces.MissionExchanges.couverture_des_references_pa_d81696")}{" "}
                {references.data.limitations.length > 0
                  ? ` : ${references.data.limitations.join(" · ")}`
                  : "."}
              </p>
            ) : null}
            <SmartField
              label={t("ui.spaces.MissionExchanges.reference_citee_ad9bb6")}
              value={draft.citation}
              allowCustomValue
              options={referenceOptions}
              onValueChange={(citation) => {
                setDrafts((previous) => {
                  const next = new Map(previous);
                  next.set(draftKey, { ...draft, citation });
                  return next;
                });
              }}
              testId="mission-exchanges-field-reference-citee"
            />
            {referencesNextCursor ? (
              <div className="space-actions space-mt-1">
                <Button
                  className="control-button"
                  isPending={scopedExtraRefs?.loading === true}
                  isDisabled={scopedExtraRefs?.loading === true}
                  onPress={() => {
                    void loadMoreReferences();
                  }}
                  data-testid="mission-exchanges-btn-charger-plus-de-references"
                >
                  {t("ui.spaces.MissionExchanges.charger_plus_de_references_df6f5e")}{" "}
                </Button>
                {scopedExtraRefs?.error ? (
                  <span
                    role="alert"
                    data-testid="mission-exchanges-alert-echec-du-chargement-des-refe"
                  >
                    {t("ui.spaces.MissionExchanges.echec_du_chargement_des_refe_4b1fa5")}
                  </span>
                ) : null}
              </div>
            ) : null}
          </UiDisclosure>
          <div className="space-actions">
            <Button
              className="control-button control-button-primary"
              type="submit"
              isDisabled={!canSend}
              data-testid="mission-exchanges-btn-envoyer-le-message"
            >
              {t("ui.spaces.MissionExchanges.envoyer_le_message_649908")}{" "}
            </Button>
            {draftBody ? (
              <span className="space-muted">
                {t("ui.spaces.MissionExchanges.brouillon_local_non_enregist_2f6e57")}
              </span>
            ) : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
