// SPDX-License-Identifier: Apache-2.0

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Button } from "react-aria-components";
import { Download, PanelLeft, Sparkles } from "lucide-react";
import { Icon } from "../components/Icons";
import {
  fetchSyncedSkills,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  type SyncedSkillEntry,
} from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute, replaceUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { TransportAdapter } from "../ipc/types";
import { newUuid } from "../ipc/uuid";
import { downloadMarkdownFile, sanitizeFilenameSegment } from "../utils/markdownExport";
import { redactSecretsForAiPrompt } from "../utils/secretRedaction";
import { InlineConfirmDialog, isRemoteRuntimeSession, QueryStateView } from "./shared";
import { ChatHistory } from "./chat/ChatHistory";
import { ChatMessageView } from "./chat/ChatMessageView";
import { ChatModelPicker } from "./chat/ChatModelPicker";
import { ChatReferencePicker } from "./chat/ChatReferencePicker";
import { ChatSendStatus } from "./chat/ChatSendStatus";
import {
  conversationLabel,
  referenceKey,
  type AssistantRequest,
  type AssistantTurn,
  type ChatMessage,
  type ChatReference,
  type MessageCommit,
} from "./chat/chatViews";
import { useChatSend, type ChatSender } from "./chat/useChatSend";
import { CHAT_PAGE_SIZE, isGenerating, latestThread, useChatThread } from "./chat/useChatThread";
import { ChatTurnStatus } from "./chat/ChatTurnStatus";
import { isValidUuid } from "./shared";
import "./chat/chat.css";

type ChatSpaceProps = {
  transport: TransportAdapter;
  projectId: string | null;
  operatorUid?: number | null;
  onConfigureModel: () => void;
  onOpenJourney?: (
    id: "workflows" | "conversations",
    source?: { intent: string; sourceMessageId: string },
  ) => void;
  composeRequest?: number;
  modelSwitchRequest?: number;
  active?: boolean;
  daemonReady?: boolean;
  demoMode?: boolean;
};

const INTENTIONS = [
  { label: "Faire le point", body: "Résume l’état de mon projet et les prochaines étapes." },
  {
    label: "Créer un workflow",
    body: "Aide-moi à préparer un workflow étape par étape.",
    journey: "workflows",
  },
  {
    label: "Organiser une mission",
    body: "Aide-moi à définir le résultat attendu et les rôles pour une mission.",
    journey: "conversations",
  },
] as const;

type Draft = { body: string; references: ChatReference[] };
const EMPTY_DRAFT: Draft = { body: "", references: [] };

const REFERENCE_LABELS = new Map([
  ["provider_profile", "Profil de modèle"],
  ["project", "Projet"],
  ["workflow_version", "Workflow"],
  ["skill_version", "Compétence"],
]);

function savedThread(projectId: string | null) {
  try {
    const value = window.sessionStorage.getItem(`unleash.chat.thread.${projectId ?? "personal"}`);
    return value !== null && isValidUuid(value) ? value : null;
  } catch {
    return null;
  }
}

function readUrlThreadId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const parsed = parseUnleashRoute();
  if (parsed.destination === "chat" && parsed.itemId && isValidUuid(parsed.itemId)) {
    return parsed.itemId;
  }
  return null;
}

function readUrlSkillParam(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const value = new URLSearchParams(window.location.search).get("skill");
    return value && value.trim().length > 0 ? value.trim() : null;
  } catch {
    return null;
  }
}

const MAX_OPEN_PROJECTS = 4;

type TrackedUnknownSend = {
  readonly commandId: string;
  readonly check: "expired" | "historical";
  readonly details: string;
};

function draftStorageKey(projectId: string | null, threadId: string | null): string {
  return `${projectId ?? "personal"}::${threadId ?? "new"}`;
}

function formatTranscriptExportMarkdown({
  title,
  modelLabel,
  messages,
}: {
  readonly title: string;
  readonly modelLabel: string | null;
  readonly messages: readonly {
    readonly speaker: string;
    readonly body: string;
    readonly createdAt: number;
  }[];
}): string {
  const formatTs = (value: number, exact = false): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const local = date.toLocaleString("fr-FR");
    return exact ? `${local} [${date.toISOString()}]` : local;
  };
  const lines: string[] = [
    `# ${title.trim() || "Conversation OVPT Unleash"}`,
    "",
    `- **Date d’export** : ${formatTs(Date.now())}`,
  ];
  if (modelLabel) {
    lines.push(`- **Modèle actif** : ${modelLabel}`);
  }
  lines.push(`- **Messages** : ${String(messages.length)}`, "", "---", "");
  if (messages.length === 0) {
    lines.push("_Aucun message enregistré dans cette conversation._", "");
  } else {
    for (const msg of messages) {
      const when = ` · ${formatTs(msg.createdAt, true)}`;
      const safeBody = redactSecretsForAiPrompt(msg.body).redacted;
      lines.push(`## ${msg.speaker}${when}`, "", safeBody, "");
    }
  }
  return lines.join("\n");
}

function ChatSenderBoundary({
  transport,
  onCommit,
  onRefresh,
  children,
}: {
  transport: TransportAdapter;
  onCommit: (commit: MessageCommit) => void;
  onRefresh: () => void;
  children: (sender: ChatSender) => ReactNode;
}) {
  const sender = useChatSend(transport, onCommit, onRefresh);
  return <>{children(sender)}</>;
}

const ChatTranscript = memo(function ChatTranscript({
  shownMessages,
  turnsByResponseId,
  transport,
  operatorUid,
  sentReceipts,
  tailId,
  recentMessage,
  transcriptRef,
  onOpenJourney,
}: {
  shownMessages: readonly ChatMessage[];
  turnsByResponseId: ReadonlyMap<string, AssistantTurn>;
  transport: TransportAdapter;
  operatorUid: number | null;
  sentReceipts: ReadonlySet<string>;
  tailId: string | undefined;
  recentMessage: Ref<HTMLElement>;
  transcriptRef: Ref<HTMLDivElement>;
  onOpenJourney?: ChatSpaceProps["onOpenJourney"];
}) {
  return (
    <div
      className="chat-transcript"
      role="group"
      aria-label="Messages de la conversation"
      ref={transcriptRef}
      tabIndex={-1}
    >
      {shownMessages.map((item) => {
        const relatedTurn = turnsByResponseId.get(item.id);
        return (
          <ChatMessageView
            key={item.id}
            item={item}
            transport={transport}
            operatorUid={operatorUid}
            {...(relatedTurn ? { turn: relatedTurn } : {})}
            {...(onOpenJourney
              ? {
                  onTransform: () => {
                    onOpenJourney("workflows", {
                      intent: item.body,
                      sourceMessageId: item.id,
                    });
                  },
                }
              : {})}
            mine={item.receiptId !== null && sentReceipts.has(item.receiptId)}
            {...(item.id === tailId ? { messageRef: recentMessage } : {})}
          />
        );
      })}
    </div>
  );
});

export function ChatSpace({ active = true, composeRequest, ...props }: ChatSpaceProps) {
  const initialMountedProjectRef = useRef<string | null>(props.projectId);
  const [openedProjects, setOpenedProjects] = useState<(string | null)[]>(() =>
    active ? [props.projectId] : [],
  );
  const [allDrafts, setAllDrafts] = useState<Map<string, Draft>>(() => new Map());
  const [requestScope, setRequestScope] = useState<{ id: number; projectId: string | null } | null>(
    () =>
      active && composeRequest !== undefined
        ? { id: composeRequest, projectId: props.projectId }
        : null,
  );

  useEffect(() => {
    if (!active) return;
    setOpenedProjects((previous) => {
      if (previous.at(-1) === props.projectId) {
        return previous;
      }
      const next = [...previous.filter((id) => id !== props.projectId), props.projectId].slice(
        -MAX_OPEN_PROJECTS,
      );
      return next;
    });
  }, [active, props.projectId]);

  useEffect(() => {
    if (active && composeRequest !== undefined) {
      setRequestScope((previous) =>
        previous?.id === composeRequest
          ? previous
          : { id: composeRequest, projectId: props.projectId },
      );
    }
  }, [active, composeRequest, props.projectId]);

  const visibleProjects = useMemo(() => {
    if (!active || openedProjects.includes(props.projectId)) {
      return openedProjects;
    }
    return [...openedProjects, props.projectId].slice(-MAX_OPEN_PROJECTS);
  }, [active, openedProjects, props.projectId]);

  return visibleProjects.map((projectId) => (
    <ScopedChat
      {...props}
      key={projectId ?? "personal"}
      projectId={projectId}
      active={active && projectId === props.projectId}
      useUrlThread={projectId === initialMountedProjectRef.current}
      allDrafts={allDrafts}
      setAllDrafts={setAllDrafts}
      {...(requestScope?.projectId === projectId ? { composeRequest: requestScope.id } : {})}
    />
  ));
}

function ScopedChat(
  props: ChatSpaceProps & {
    useUrlThread?: boolean;
    allDrafts: ReadonlyMap<string, Draft>;
    setAllDrafts: React.Dispatch<React.SetStateAction<Map<string, Draft>>>;
  },
) {
  const [sendSessionKey, setSendSessionKey] = useState(0);
  const [threadId, setThreadId] = useState<string | null>(() =>
    props.demoMode
      ? null
      : (props.useUrlThread ?? true)
        ? (readUrlThreadId() ?? savedThread(props.projectId))
        : savedThread(props.projectId),
  );
  const [attempt, setAttempt] = useState(0);
  const [lastCommit, setLastCommit] = useState<MessageCommit | null>(null);
  const [sentReceipts, setSentReceipts] = useState<Set<string>>(() => new Set());
  const [trackedUnknowns, setTrackedUnknowns] = useState<Map<string | null, TrackedUnknownSend>>(
    () => new Map(),
  );

  const refresh = useCallback(() => {
    setAttempt((next) => next + 1);
  }, []);

  const handleCommit = useCallback(
    (commit: MessageCommit) => {
      props.setAllDrafts((previous) => {
        const updated = new Map(previous);
        updated.delete(draftStorageKey(props.projectId, threadId));
        return updated;
      });
      setThreadId(commit.conversationId);
      if ((props.active ?? true) && !props.demoMode && typeof window !== "undefined") {
        const parsed = parseUnleashRoute();
        pushUnleashRoute({
          destination: "chat",
          itemId: commit.conversationId,
          query: parsed.query,
        });
      }
      setSentReceipts((previous) => new Set(previous).add(commit.receiptId));
      setLastCommit(commit);
      refresh();
    },
    [props, refresh, threadId],
  );

  return (
    <ChatSenderBoundary
      key={sendSessionKey}
      transport={props.transport}
      onCommit={handleCommit}
      onRefresh={refresh}
    >
      {(sender) => (
        <ScopedChatInner
          {...props}
          sender={sender}
          threadId={threadId}
          setThreadId={setThreadId}
          attempt={attempt}
          refresh={refresh}
          lastCommit={lastCommit}
          sentReceipts={sentReceipts}
          trackedUnknowns={trackedUnknowns}
          setTrackedUnknowns={setTrackedUnknowns}
          onIsolateUnknownSend={(record) => {
            setTrackedUnknowns((prev) => {
              const next = new Map(prev);
              next.set(threadId, record);
              return next;
            });
            setSendSessionKey((k) => k + 1);
            setThreadId(null);
            if ((props.active ?? true) && !props.demoMode && typeof window !== "undefined") {
              const parsed = parseUnleashRoute();
              pushUnleashRoute({
                destination: "chat",
                itemId: null,
                query: parsed.query,
              });
            }
          }}
        />
      )}
    </ChatSenderBoundary>
  );
}

function ScopedChatInner({
  transport,
  projectId,
  operatorUid = null,
  onConfigureModel,
  onOpenJourney,
  composeRequest,
  modelSwitchRequest,
  active = true,
  daemonReady = true,
  demoMode = false,
  allDrafts,
  setAllDrafts,
  sender,
  threadId,
  setThreadId,
  attempt,
  refresh,
  lastCommit,
  sentReceipts,
  trackedUnknowns,
  setTrackedUnknowns,
  onIsolateUnknownSend,
}: ChatSpaceProps & {
  allDrafts: ReadonlyMap<string, Draft>;
  setAllDrafts: React.Dispatch<React.SetStateAction<Map<string, Draft>>>;
  sender: ChatSender;
  threadId: string | null;
  setThreadId: React.Dispatch<React.SetStateAction<string | null>>;
  attempt: number;
  refresh: () => void;
  lastCommit: MessageCommit | null;
  sentReceipts: ReadonlySet<string>;
  trackedUnknowns: ReadonlyMap<string | null, TrackedUnknownSend>;
  setTrackedUnknowns: React.Dispatch<React.SetStateAction<Map<string | null, TrackedUnknownSend>>>;
  onIsolateUnknownSend: (record: TrackedUnknownSend) => void;
}) {
  const [historyOpen, setHistoryOpen] = useState(
    () => window.matchMedia("(min-width: 1000px)").matches,
  );
  const [referencesOpen, setReferencesOpen] = useState(false);
  const [activeSkill, setActiveSkill] = useState<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly version: string;
  } | null>(null);
  const appliedSkillParamRef = useRef<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<AssistantRequest | null>(null);
  const [modelValidationError, setModelValidationError] = useState<string | null>(null);
  const [openModelOptionsSignal, setOpenModelOptionsSignal] = useState(0);
  const [pendingRetryMessage, setPendingRetryMessage] = useState<ChatMessage | null>(null);
  const [pendingSuggestionBody, setPendingSuggestionBody] = useState<string | null>(null);
  const [previousDraftSnapshot, setPreviousDraftSnapshot] = useState<Draft | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");
  const [shownCount, setShownCount] = useState(CHAT_PAGE_SIZE);
  const [appliedComposeRequest, setAppliedComposeRequest] = useState<number>();
  const titleId = useId();
  const historyId = useId();
  const noticeId = useId();
  const textbox = useRef<HTMLTextAreaElement>(null);
  const atTriggerCaretRef = useRef<number | null>(null);
  const focusedComposeRequest = useRef<number | undefined>(undefined);
  const modelControls = useRef<HTMLDivElement>(null);
  const recentMessage = useRef<HTMLElement>(null);
  const openedTail = useRef<string | null>(null);
  const followedMessage = useRef<string | null>(null);
  const lastAnnouncedAssistantRef = useRef<{ threadId: string | null; messageId: string | null }>({
    threadId: null,
    messageId: null,
  });
  const transcript = useRef<HTMLDivElement>(null);
  const revealingHistory = useRef(false);

  const enabled = active && daemonReady && !demoMode;
  const currentDraftKey = draftStorageKey(projectId, threadId);
  const draft = allDrafts.get(currentDraftKey) ?? EMPTY_DRAFT;
  const { reading, hasOlderPages, loadingOlderPages, loadOlderPages } = useChatThread(
    transport,
    projectId,
    enabled ? threadId : null,
    attempt,
  );
  const detail = latestThread(reading);
  const visibleReading =
    detail && reading.state !== "ready" ? { state: "ready" as const, data: detail } : reading;
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const isRemoteMode = isRemoteRuntimeSession(runtime);
  const generating = detail?.turns.some(isGenerating) ?? false;
  const conversation = detail?.conversation ?? null;
  const readOnlyThread =
    readOnlySession ||
    (conversation !== null && (conversation.missionId !== null || conversation.state !== "open"));
  const latestCommit = lastCommit?.conversationId === threadId ? lastCommit : null;
  const latestId = latestCommit?.messageId ?? null;
  const sentTurn = detail?.turns.find((turn) => turn.messageId === latestId);
  const tailId = detail?.messages.at(-1)?.id;
  const messageCount = detail?.messages.length ?? 0;
  const longThread = messageCount > CHAT_PAGE_SIZE;
  const recentArrival =
    tailId !== undefined && (tailId === latestId || tailId === sentTurn?.responseMessageId);
  const shownMessages = useMemo(
    () => detail?.messages.slice(-shownCount) ?? [],
    [detail?.messages, shownCount],
  );
  const turnsByResponseId = useMemo(() => {
    const map = new Map<string, AssistantTurn>();
    for (const turn of detail?.turns ?? []) {
      if (turn.responseMessageId) {
        map.set(turn.responseMessageId, turn);
      }
    }
    return map;
  }, [detail?.turns]);
  const shownIds = useMemo(() => new Set(shownMessages.map(({ id }) => id)), [shownMessages]);
  const trackedUnknownForThread = trackedUnknowns.get(threadId) ?? null;

  useEffect(() => {
    const lastAssistant = [...(detail?.messages ?? [])]
      .reverse()
      .find((msg) => msg.author === "assistant");
    const lastAssistantId = lastAssistant?.id ?? null;
    if (lastAnnouncedAssistantRef.current.threadId !== threadId) {
      lastAnnouncedAssistantRef.current = { threadId, messageId: lastAssistantId };
      return;
    }
    if (
      lastAssistantId !== null &&
      lastAnnouncedAssistantRef.current.messageId !== lastAssistantId
    ) {
      lastAnnouncedAssistantRef.current = { threadId, messageId: lastAssistantId };
      setLiveAnnouncement("Nouvelle réponse de l’assistant reçue.");
    }
  }, [detail?.messages, threadId]);

  useEffect(() => {
    if (!enabled || threadId === null || tailId === undefined) return;
    const opening = openedTail.current !== threadId;
    openedTail.current = threadId;
    if ((opening && longThread) || (recentArrival && followedMessage.current !== tailId)) {
      const element = recentMessage.current;
      if (typeof element?.scrollIntoView === "function") {
        element.scrollIntoView({ block: longThread ? "center" : "nearest" });
      }
      followedMessage.current = tailId;
    }
  }, [enabled, longThread, recentArrival, tailId, threadId]);

  useEffect(() => {
    if (!revealingHistory.current) return;
    revealingHistory.current = false;
    const element = transcript.current;
    element?.focus({ preventScroll: true });
    if (typeof element?.scrollIntoView === "function") {
      element.scrollIntoView({ block: "start" });
    }
  }, [shownCount]);

  useEffect(() => {
    if (demoMode) return;
    try {
      const key = `unleash.chat.thread.${projectId ?? "personal"}`;
      if (threadId === null) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, threadId);
    } catch {
      /* The conversation remains available in the daemon history. */
    }
  }, [demoMode, projectId, threadId]);

  useEffect(() => {
    if (!active || demoMode || typeof window === "undefined") {
      return;
    }
    const handlePopState = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination === "chat") {
        const nextThread = parsed.itemId && isValidUuid(parsed.itemId) ? parsed.itemId : null;
        setThreadId((current) => (current === nextThread ? current : nextThread));
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [active, demoMode, setThreadId]);

  useEffect(() => {
    if (!active || demoMode || typeof window === "undefined") {
      return;
    }
    const parsed = parseUnleashRoute();
    if (parsed.destination === "chat" && threadId !== null && parsed.itemId !== threadId) {
      replaceUnleashRoute({
        destination: "chat",
        itemId: threadId,
        query: parsed.query,
      });
    }
  }, [active, demoMode, threadId]);

  useEffect(() => {
    if (!active || typeof window === "undefined") {
      return;
    }
    const controller = new AbortController();
    const applySkillFromLocation = (): void => {
      const skillParam = readUrlSkillParam();
      if (!skillParam || skillParam === appliedSkillParamRef.current) {
        return;
      }
      appliedSkillParamRef.current = skillParam;
      const attachSkillChoice = (entry: {
        readonly id: string;
        readonly name: string;
        readonly description: string;
        readonly version: string;
      }): void => {
        setActiveSkill(entry);
        const ref: ChatReference = {
          label: entry.name,
          description: entry.description || "Compétence synchronisée AIFM",
          attachment: {
            kind: "skill_version",
            id: entry.id,
            ...(entry.version ? { version: entry.version } : {}),
          },
        };
        const refKey = referenceKey(ref.attachment);
        setAllDrafts((previous) => {
          const updated = new Map(previous);
          const key = draftStorageKey(projectId, threadId);
          const current = previous.get(key) ?? EMPTY_DRAFT;
          if (!current.references.some((item) => referenceKey(item.attachment) === refKey)) {
            updated.set(key, {
              ...current,
              references: [...current.references, ref],
            });
          }
          return updated;
        });
        textbox.current?.focus();
      };

      void fetchSyncedSkills({ signal: controller.signal })
        .then((catalog) => {
          if (controller.signal.aborted) return;
          const found: SyncedSkillEntry | undefined = catalog.skills.find(
            (item) => item.id === skillParam,
          );
          attachSkillChoice({
            id: found?.id ?? skillParam,
            name: found?.name ?? skillParam,
            description: found?.description ?? "Compétence sélectionnée depuis AIFM",
            version: found?.version ?? "1.0.0",
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          attachSkillChoice({
            id: skillParam,
            name: skillParam,
            description: "Compétence sélectionnée depuis l’Atelier",
            version: "1.0.0",
          });
        });
    };

    applySkillFromLocation();
    window.addEventListener("popstate", applySkillFromLocation);
    return () => {
      controller.abort();
      window.removeEventListener("popstate", applySkillFromLocation);
    };
  }, [active, projectId, setAllDrafts, threadId]);

  function setDraft(change: (previous: Draft) => Draft) {
    setAllDrafts((previous) => {
      const updated = new Map(previous);
      updated.set(currentDraftKey, change(previous.get(currentDraftKey) ?? EMPTY_DRAFT));
      return updated;
    });
  }

  function attach(reference: ChatReference) {
    const key = referenceKey(reference.attachment);
    setDraft((previous) =>
      previous.references.some((ref) => referenceKey(ref.attachment) === key)
        ? previous
        : { ...previous, references: [...previous.references, reference] },
    );
  }

  function selectThread(next: string | null) {
    if (sender.locked) return;
    changeThread(next);
    if (next === null) textbox.current?.focus();
  }

  const { locked: senderLocked, reset: resetSender } = sender;

  function changeThread(next: string | null) {
    setThreadId(next);
    if (active && !demoMode && typeof window !== "undefined") {
      const parsed = parseUnleashRoute();
      pushUnleashRoute({
        destination: "chat",
        itemId: next,
        query: parsed.query,
      });
    }
    setShownCount(CHAT_PAGE_SIZE);
    openedTail.current = null;
    followedMessage.current = null;
    resetSender();
  }

  useEffect(() => {
    if (
      active &&
      composeRequest !== undefined &&
      composeRequest !== appliedComposeRequest &&
      (threadId === null || !enabled || reading.state !== "loading" || senderLocked)
    ) {
      if (readOnlyThread && !senderLocked) {
        setThreadId(null);
        setShownCount(CHAT_PAGE_SIZE);
        openedTail.current = null;
        followedMessage.current = null;
        resetSender();
      }
      setAppliedComposeRequest(composeRequest);
    }
  }, [
    active,
    appliedComposeRequest,
    composeRequest,
    enabled,
    readOnlyThread,
    reading.state,
    resetSender,
    senderLocked,
    setThreadId,
    threadId,
  ]);

  useLayoutEffect(() => {
    if (
      !active ||
      appliedComposeRequest === undefined ||
      appliedComposeRequest === focusedComposeRequest.current
    ) {
      return;
    }
    focusedComposeRequest.current = appliedComposeRequest;
    textbox.current?.focus();
  }, [active, appliedComposeRequest]);

  useLayoutEffect(() => {
    const element = textbox.current;
    if (!element || !active || readOnlyThread) {
      return;
    }
    const supportsFieldSizing =
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("field-sizing", "content");
    if (supportsFieldSizing) {
      return;
    }
    element.style.height = "auto";
    if (element.scrollHeight > 0) {
      element.style.height = `${String(Math.max(72, Math.min(element.scrollHeight, 240)))}px`;
    }
  }, [active, draft.body, readOnlyThread]);

  function startWith(body: string) {
    if (draft.body.trim().length > 0 && draft.body.trim() !== body.trim()) {
      setPendingSuggestionBody(body);
      return;
    }
    setPendingSuggestionBody(null);
    setDraft((previous) => ({ ...previous, body }));
    textbox.current?.focus();
  }

  function applyRetryDraft(original: ChatMessage) {
    setPreviousDraftSnapshot(
      draft.body.trim().length > 0 || draft.references.length > 0 ? draft : null,
    );
    setDraft((previous) => ({
      body: original.body,
      references: original.attachments.map((attachment) => {
        const key = referenceKey(attachment);
        const retained = previous.references.find(
          (reference) => referenceKey(reference.attachment) === key,
        );
        return (
          retained ?? {
            attachment,
            label: REFERENCE_LABELS.get(attachment.kind) ?? "Référence",
            description: REFERENCE_LABELS.get(attachment.kind) ?? "Élément joint",
          }
        );
      }),
    }));
    textbox.current?.focus();
  }

  function prepareRetry(original: ChatMessage) {
    if (sender.locked || readOnlyThread) return;
    const hasExistingDraft =
      (draft.body.trim().length > 0 && draft.body.trim() !== original.body.trim()) ||
      draft.references.length > 0;
    if (hasExistingDraft) {
      setPendingRetryMessage(original);
      return;
    }
    applyRetryDraft(original);
  }

  const canSend =
    enabled &&
    !sender.locked &&
    !generating &&
    selectedModel !== null &&
    modelValidationError === null &&
    draft.body.trim() !== "" &&
    (threadId === null || (reading.state === "ready" && conversation !== null && !readOnlyThread));

  function send() {
    if (!canSend) return;
    sender.submit({
      projectId,
      conversationId: threadId ?? newUuid(),
      revision: conversation?.revision ?? 0,
      body: draft.body.trim(),
      attachments: draft.references.map(({ attachment }) => attachment),
      assistantRequest: selectedModel,
    });
  }

  function onComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey) return;
    const caret = event.currentTarget.selectionStart;
    const beforeCaret = event.currentTarget.value.slice(0, caret);
    if (
      event.key === "@" &&
      enabled &&
      !sender.locked &&
      (beforeCaret === "" || /\s$/u.test(beforeCaret))
    ) {
      event.preventDefault();
      atTriggerCaretRef.current = caret;
      setReferencesOpen(true);
    } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      send();
    }
  }

  let notice =
    modelValidationError !== null
      ? modelValidationError
      : selectedModel === null
        ? isEnterpriseMode
          ? "Chargement du modèle entreprise…"
          : "Choisissez un modèle pour recevoir une réponse."
        : "Entrée pour envoyer · Maj + Entrée pour une nouvelle ligne";
  if (demoMode)
    notice = isRemoteMode
      ? "Aperçu démo. Connectez le service Unleash pour envoyer un message."
      : "Aperçu démo. Connectez le service local pour envoyer un message.";
  else if (!enabled)
    notice = isRemoteMode
      ? "Connexion au service de l’espace en cours…"
      : "Connectez le service local pour envoyer un message.";
  else if (conversation?.missionId) notice = "Poursuivez ce fil depuis Missions.";
  else if (readOnlySession)
    notice = "Session en lecture seule — l'envoi de messages est désactivé.";
  else if (readOnlyThread) notice = "Cette conversation est archivée.";
  else if (sender.locked)
    notice =
      "Envoi en cours ou en attente de vérification — vérifiez le reçu avant un nouvel envoi.";
  else if (generating)
    notice =
      "Réponse de l’assistant en cours — vous pourrez envoyer un autre message une fois la réponse terminée.";
  const pinnedProfile = detail?.turns.at(-1);
  const canExportMarkdown = threadId !== null && reading.state === "ready" && detail !== undefined;

  function exportCurrentChatMarkdown() {
    if (threadId === null || reading.state !== "ready" || detail === undefined) return;
    const title = conversation ? conversationLabel(conversation) : "Conversation";
    const messages = detail.messages.map((msg) => {
      const relatedTurn = turnsByResponseId.get(msg.id);
      const isAssistant = msg.author === "assistant" || msg.author === "agent";
      const isSystem = msg.author === "system";
      const isMine =
        (msg.receiptId !== null && sentReceipts.has(msg.receiptId)) ||
        (operatorUid !== null && msg.author === `uid:${String(operatorUid)}`);
      const speaker = isAssistant
        ? `Assistant${relatedTurn?.model ? ` (${relatedTurn.model})` : ""}`
        : isSystem
          ? "Système"
          : isMine
            ? "Vous"
            : "Participant";
      return {
        speaker,
        body: msg.body,
        createdAt: msg.createdAt,
      };
    });
    const md = formatTranscriptExportMarkdown({
      title,
      modelLabel: pinnedProfile?.model ?? null,
      messages,
    });
    downloadMarkdownFile(`unleash-chat-${sanitizeFilenameSegment(title, "session")}.md`, md);
  }

  return (
    <section
      className="chat-space"
      aria-labelledby={titleId}
      data-history={historyOpen}
      hidden={!active}
    >
      <header className="chat-bar">
        <Button
          className="chat-text-button chat-history-toggle"
          aria-label="Historique"
          aria-expanded={historyOpen}
          {...(historyOpen ? { "aria-controls": historyId } : {})}
          onPress={() => {
            setHistoryOpen((open) => !open);
          }}
        >
          <PanelLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>Historique</span>
        </Button>
        {!historyOpen ? (
          <Button
            className="control-button"
            isDisabled={sender.locked}
            onPress={() => {
              selectThread(null);
            }}
          >
            <Icon name="plus" /> Nouvelle question
          </Button>
        ) : null}
        <Button
          className="chat-text-button"
          {...(active ? { "data-testid": "chat-export-markdown" } : {})}
          aria-label="Exporter la conversation en Markdown"
          isDisabled={!canExportMarkdown}
          onPress={exportCurrentChatMarkdown}
        >
          <Download size={15} strokeWidth={1.85} aria-hidden="true" />
          <span>Exporter .md</span>
        </Button>
      </header>
      {historyOpen ? (
        <ChatHistory
          id={historyId}
          transport={transport}
          projectId={projectId}
          activeId={threadId}
          enabled={enabled}
          selectionLocked={sender.locked}
          refresh={attempt}
          onSelect={selectThread}
          onNew={() => {
            selectThread(null);
          }}
        />
      ) : null}
      <div className="chat-main">
        {threadId === null ? (
          <div className="chat-welcome">
            <h1 id={titleId}>Poser une question</h1>
            <p className="chat-welcome-subtitle">
              Posez une question sur votre code, préparez un workflow ou lancez une mission.
            </p>
            <div className="chat-intentions" role="group" aria-label="Suggestions de questions">
              {INTENTIONS.map((intention) => (
                <Button
                  key={intention.label}
                  className="chat-intention"
                  isDisabled={sender.locked || (!("journey" in intention) && readOnlyThread)}
                  onPress={() => {
                    if ("journey" in intention && onOpenJourney) onOpenJourney(intention.journey);
                    else if (!readOnlyThread) startWith(intention.body);
                  }}
                >
                  <span>{intention.label}</span>
                  <Icon name="arrow-up-right" />
                </Button>
              ))}
            </div>
            {enabled && selectedModel === null && !isEnterpriseMode ? (
              <div className="chat-welcome-model-tip">
                <span>Sélectionnez ou configurez un modèle prêt pour démarrer.</span>
                <Button className="control-button" onPress={onConfigureModel}>
                  Paramétrer les modèles
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="chat-thread">
            <div className="chat-thread-header">
              <h1 id={titleId}>
                {conversation ? conversationLabel(conversation) : "Conversation"}
              </h1>
              {enabled ? (
                <Button className="chat-text-button" onPress={refresh}>
                  Actualiser
                </Button>
              ) : null}
            </div>
            {enabled ? (
              <>
                <QueryStateView
                  reading={visibleReading}
                  emptyCheck={(value) => value.messages.length === 0 && value.turns.length === 0}
                  emptyLabel="Ce fil est vide."
                  loadingLabel="Chargement de la conversation…"
                  errorLabel="Impossible de charger la conversation."
                  onRetry={refresh}
                >
                  {({ messages, turns }) => (
                    <>
                      <ChatTranscript
                        shownMessages={shownMessages}
                        turnsByResponseId={turnsByResponseId}
                        transport={transport}
                        operatorUid={operatorUid}
                        sentReceipts={sentReceipts}
                        tailId={tailId}
                        recentMessage={recentMessage}
                        transcriptRef={transcript}
                        onOpenJourney={onOpenJourney}
                      />
                      {turns
                        .filter(
                          (turn) =>
                            turn.state !== "succeeded" &&
                            (shownIds.has(turn.messageId) ||
                              turn === pinnedProfile ||
                              isGenerating(turn)),
                        )
                        .map((turn) => (
                          <ChatTurnStatus
                            key={turn.id}
                            turn={turn}
                            projectId={projectId}
                            transport={transport}
                            onRefresh={refresh}
                            canStop={!readOnlySession}
                            canRetry={!readOnlyThread && !sender.locked}
                            retryDisabledReason={
                              readOnlySession
                                ? "Reprise indisponible en session de lecture seule."
                                : conversation?.missionId
                                  ? "Ce fil est rattaché à une mission : poursuivez-le depuis Missions."
                                  : readOnlyThread
                                    ? "Cette conversation est archivée : la reprise est désactivée."
                                    : sender.locked
                                      ? "Un envoi est en cours ou à vérifier."
                                      : undefined
                            }
                            onRetry={() => {
                              const original = messages.find(
                                (message) => message.id === turn.messageId,
                              );
                              if (original) prepareRetry(original);
                            }}
                          />
                        ))}
                      {messageCount > shownCount || hasOlderPages ? (
                        <div className="chat-inline">
                          <Button
                            className="control-button"
                            isDisabled={loadingOlderPages}
                            onPress={() => {
                              revealingHistory.current = true;
                              setShownCount((count) => count + CHAT_PAGE_SIZE);
                              if (hasOlderPages && messageCount <= shownCount) {
                                loadOlderPages();
                              }
                            }}
                          >
                            {loadingOlderPages
                              ? "Chargement des messages précédents…"
                              : "Afficher les messages précédents"}
                          </Button>
                        </div>
                      ) : null}
                    </>
                  )}
                </QueryStateView>
                {detail && reading.state === "error" ? (
                  <QueryStateView
                    reading={reading}
                    emptyCheck={() => false}
                    emptyLabel=""
                    errorLabel="Impossible d’actualiser la conversation."
                    onRetry={refresh}
                  >
                    {() => null}
                  </QueryStateView>
                ) : null}
              </>
            ) : null}
          </div>
        )}
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {liveAnnouncement}
        </div>
        {trackedUnknownForThread ? (
          <div className="chat-feedback" role="status" data-testid="chat-tracked-unknown-banner">
            <strong>
              Envoi précédent non confirmé (
              {trackedUnknownForThread.check === "expired" ? "reçu expiré" : "lignée historique"}).
            </strong>
            <p className="chat-muted">
              Référence conservée : <code>{trackedUnknownForThread.commandId}</code>. Vérifiez
              l’historique du fil avant tout nouvel envoi.
            </p>
            <Button
              className="chat-text-button"
              onPress={() => {
                setTrackedUnknowns((prev) => {
                  const next = new Map(prev);
                  next.delete(threadId);
                  return next;
                });
              }}
            >
              Masquer ce rappel
            </Button>
          </div>
        ) : null}
        {pendingSuggestionBody !== null ? (
          <div className="chat-feedback" role="status" data-testid="chat-suggestion-confirm">
            <span>Votre brouillon contient déjà du texte. Que souhaitez-vous faire ?</span>
            <div className="chat-inline">
              <Button
                className="control-button"
                onPress={() => {
                  setPreviousDraftSnapshot(draft);
                  setDraft((previous) => ({ ...previous, body: pendingSuggestionBody }));
                  setPendingSuggestionBody(null);
                  textbox.current?.focus();
                }}
              >
                Remplacer le texte
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setPreviousDraftSnapshot(draft);
                  setDraft((previous) => ({
                    ...previous,
                    body: `${previous.body.trimEnd()}\n${pendingSuggestionBody}`,
                  }));
                  setPendingSuggestionBody(null);
                  textbox.current?.focus();
                }}
              >
                Ajouter à la suite
              </Button>
              <Button
                className="chat-text-button"
                onPress={() => {
                  setPendingSuggestionBody(null);
                  textbox.current?.focus();
                }}
              >
                Annuler
              </Button>
            </div>
          </div>
        ) : null}
        {previousDraftSnapshot !== null ? (
          <div className="chat-inline" role="status">
            <span className="chat-muted">Brouillon précédent mis de côté.</span>
            <Button
              className="chat-text-button"
              onPress={() => {
                setDraft(() => previousDraftSnapshot);
                setPreviousDraftSnapshot(null);
                textbox.current?.focus();
              }}
            >
              Restaurer le brouillon précédent
            </Button>
          </div>
        ) : null}
        <div className="chat-compose" hidden={readOnlyThread}>
          {activeSkill ? (
            <div
              className="ui-wizard-info-box space-mb-2"
              role="status"
              data-testid="chat-active-skill-banner"
            >
              <Sparkles size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>
                <strong>Compétence active : {activeSkill.name}</strong>
                {activeSkill.description ? ` — ${activeSkill.description}` : ""}
              </span>
              <Button
                className="chat-text-button"
                aria-label={`Retirer la compétence ${activeSkill.name}`}
                onPress={() => {
                  const removedId = activeSkill.id;
                  setActiveSkill(null);
                  setDraft((previous) => ({
                    ...previous,
                    references: previous.references.filter(
                      (ref) =>
                        !(
                          ref.attachment.kind === "skill_version" && ref.attachment.id === removedId
                        ),
                    ),
                  }));
                }}
              >
                Retirer
              </Button>
            </div>
          ) : null}
          <form
            className="chat-compose-form"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <label htmlFor={titleId + "-question"} className="sr-only">
              Votre question
            </label>
            <textarea
              id={titleId + "-question"}
              {...(active ? { "data-testid": "chat-composer-input" } : {})}
              aria-describedby={noticeId}
              ref={textbox}
              placeholder={
                activeSkill
                  ? `Posez votre question avec la compétence « ${activeSkill.name} »…`
                  : "Écrivez votre question…"
              }
              value={draft.body}
              readOnly={sender.locked || readOnlyThread}
              onChange={(event) => {
                const body = event.currentTarget.value;
                setDraft((previous) => ({ ...previous, body }));
              }}
              onKeyDown={onComposerKey}
            />
            {draft.references.length > 0 ? (
              <ul className="chat-reference-chips" aria-label="Références jointes">
                {draft.references.map((reference, index) => (
                  <li key={`${referenceKey(reference.attachment)}-${String(index)}`}>
                    <span title={reference.description}>{reference.label}</span>
                    <Button
                      className="chat-text-button"
                      aria-label={`Retirer ${reference.label}`}
                      isDisabled={sender.locked}
                      onPress={() => {
                        setDraft((previous) => ({
                          ...previous,
                          references: previous.references.filter(
                            (_, position) => position !== index,
                          ),
                        }));
                      }}
                    >
                      <Icon name="close" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="chat-compose-actions">
              {enabled && !readOnlyThread ? (
                <div ref={modelControls} className="chat-composer-model">
                  <ChatModelPicker
                    key={threadId ?? "new"}
                    transport={transport}
                    projectId={projectId}
                    onConfigureModel={onConfigureModel}
                    onReference={attach}
                    writeLocked={sender.locked || generating}
                    onSelection={setSelectedModel}
                    onValidationError={setModelValidationError}
                    openOptionsRequest={openModelOptionsSignal}
                    newConversation={threadId === null}
                    {...(modelSwitchRequest !== undefined
                      ? { openRequest: modelSwitchRequest }
                      : {})}
                    {...(pinnedProfile ? { conversationProfile: pinnedProfile } : {})}
                  />
                </div>
              ) : null}
              <div className="chat-compose-submit-group">
                <Button
                  className="chat-text-button"
                  aria-label="Ajouter une référence"
                  isDisabled={!enabled || sender.locked}
                  onPress={() => {
                    atTriggerCaretRef.current = null;
                    setReferencesOpen(true);
                  }}
                >
                  Référence <span aria-hidden="true">@</span>
                </Button>
                <Button
                  type="submit"
                  className="control-button control-button-primary"
                  {...(active ? { "data-testid": "chat-composer-send" } : {})}
                  isDisabled={!canSend}
                >
                  Envoyer <Icon name="arrow-up" />
                </Button>
              </div>
            </div>
          </form>
        </div>
        <p id={noticeId} className="chat-muted chat-notice">
          {notice}
          {modelValidationError !== null ? (
            <>
              {" "}
              <Button
                className="chat-text-button"
                onPress={() => {
                  setOpenModelOptionsSignal((n) => n + 1);
                }}
              >
                Corriger la limite
              </Button>
            </>
          ) : null}
        </p>
        <ChatSendStatus
          sender={sender}
          active={enabled}
          showCommitted={sentTurn === undefined}
          onIsolateUnknown={() => {
            if (
              sender.state.kind === "unknown" &&
              (sender.state.check === "expired" || sender.state.check === "historical")
            ) {
              onIsolateUnknownSend({
                commandId: sender.state.command.command_id,
                check: sender.state.check,
                details: sender.state.details,
              });
            }
          }}
        />
      </div>
      <InlineConfirmDialog
        open={pendingRetryMessage !== null}
        title="Remplacer votre brouillon en cours ?"
        description="Votre compositeur contient déjà du texte ou des références jointes. Reprendre la question précédente remplacera ce brouillon (vous pourrez le restaurer ensuite)."
        confirmLabel="Reprendre cette question"
        testId="chat-retry-replace-confirm"
        onConfirm={() => {
          const target = pendingRetryMessage;
          setPendingRetryMessage(null);
          if (target) {
            applyRetryDraft(target);
            window.setTimeout(() => {
              textbox.current?.focus();
            }, 0);
          }
        }}
        onCancel={() => {
          setPendingRetryMessage(null);
          textbox.current?.focus();
        }}
      />
      {referencesOpen && enabled && !readOnlyThread ? (
        <ChatReferencePicker
          transport={transport}
          projectId={projectId}
          onSelect={(reference) => {
            atTriggerCaretRef.current = null;
            attach(reference);
            setReferencesOpen(false);
            textbox.current?.focus();
          }}
          onClose={() => {
            const caret = atTriggerCaretRef.current;
            atTriggerCaretRef.current = null;
            setReferencesOpen(false);
            if (caret !== null) {
              setDraft((previous) => ({
                ...previous,
                body: `${previous.body.slice(0, caret)}@${previous.body.slice(caret)}`,
              }));
              window.setTimeout(() => {
                const el = textbox.current;
                if (el) {
                  el.focus();
                  el.setSelectionRange(caret + 1, caret + 1);
                }
              }, 0);
            } else {
              textbox.current?.focus();
            }
          }}
        />
      ) : null}
    </section>
  );
}
