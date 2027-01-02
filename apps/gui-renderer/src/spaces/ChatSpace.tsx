// SPDX-License-Identifier: Apache-2.0

import { createLocalizedMap, t, translate, useI18n } from "../i18n";
import { formatLocalizedLocaleString } from "../i18n/formatters";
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
  type Ref,
} from "react";
import { Button } from "react-aria-components";
import { Download, PanelLeft, PenLine, Sparkles } from "lucide-react";
import { Icon } from "../components/Icons";
import {
  buildUnleashToScribeDeepLink,
  resolveOvptSuiteContext,
} from "../components/suite/ovptSuiteContext";
import { publishArtifactToDam, SuiteBridgeConflictError } from "../ipc/suiteApi";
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
import {
  ChatHistory,
  EMPTY_HISTORY_SEARCH_STATE,
  type ChatHistorySearchState,
} from "./chat/ChatHistory";
import { ChatMessageView, formatParticipantDetail } from "./chat/ChatMessageView";
import { ChatModelPicker, type ChatModelPickerStatus } from "./chat/ChatModelPicker";
import { ChatReferencePicker } from "./chat/ChatReferencePicker";
import { ChatSendStatus } from "./chat/ChatSendStatus";
import {
  conversationDetail,
  conversationLabel,
  referenceKey,
  type AssistantRequest,
  type AssistantTurn,
  type ChatAttachment,
  type ChatMessage,
  type ChatReference,
  type MessageCommit,
} from "./chat/chatViews";
import { useChatSend, type ChatSendDraftBinding, type ChatSender } from "./chat/useChatSend";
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
  unifiedMode?: boolean;
  onCreateProject?: () => void;
  onCreateProjectInline?: (name: string) => Promise<void>;
  onSelectProject?: (projectId: string) => void;
  hectorHandoff?: {
    readonly missionId: string | null;
    readonly prompt: string | null;
    readonly returnUrl: string | null;
    readonly nonce: number;
  } | null;
  onDismissHectorHandoff?: () => void;
  aiguardResumeSignal?: number;
};

const CHAT_QUICKSTART_DISMISSED_KEY = "ovpt.unleash.chatQuickstart.dismissed";
let memoryChatQuickstartDismissed = false;

function readChatQuickstartDismissed(): boolean {
  if (typeof window === "undefined") return memoryChatQuickstartDismissed;
  try {
    return window.localStorage.getItem(CHAT_QUICKSTART_DISMISSED_KEY) === "1";
  } catch {
    return memoryChatQuickstartDismissed;
  }
}

function writeChatQuickstartDismissed(dismissed: boolean): void {
  memoryChatQuickstartDismissed = dismissed;
  if (typeof window === "undefined") return;
  try {
    if (dismissed) {
      window.localStorage.setItem(CHAT_QUICKSTART_DISMISSED_KEY, "1");
    } else {
      window.localStorage.removeItem(CHAT_QUICKSTART_DISMISSED_KEY);
    }
  } catch {
    // Fallback to memory flag when storage is restricted.
  }
}

const INTENTIONS = [
  {
    get label() {
      return t("chat.intent.recap");
    },
    get body() {
      return t("ui.spaces.ChatSpace.resume_l_etat_de_mon_projet__419817");
    },
  },
  {
    get label() {
      return t("ui.spaces.ChatSpace.creer_un_workflow_22f995");
    },
    get body() {
      return t("ui.spaces.ChatSpace.aide_moi_a_preparer_un_workf_744b53");
    },
    journey: "workflows",
  },
  {
    get label() {
      return t("chat.intent.mission");
    },
    get body() {
      return t("ui.spaces.ChatSpace.aide_moi_a_definir_le_result_f521d0");
    },
    journey: "conversations",
  },
] as const;

type Draft = { body: string; references: ChatReference[] };
const EMPTY_DRAFT: Draft = { body: "", references: [] };

const REFERENCE_LABELS = createLocalizedMap([
  ["provider_profile", "ui.spaces.ChatSpace.profil_de_modele_2bdf8a"],
  ["project", "ui.components.WorkflowRunPanel.projet_a9de3a"],
  ["workflow_version", "ui.spaces.ChatSpace.workflow_d7a484"],
  ["skill_version", "ui.spaces.ChatSpace.competence_af548e"],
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

function queryWithoutSkill(query: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(query);
  next.delete("skill");
  return next;
}

function clearUrlSkillParam(): void {
  if (typeof window === "undefined") return;
  const parsed = parseUnleashRoute();
  if (!parsed.query.has("skill")) return;
  replaceUnleashRoute({
    destination: parsed.destination,
    itemId: parsed.itemId,
    subView: parsed.subView,
    query: queryWithoutSkill(parsed.query),
  });
}

function loadSavedHistorySearch(projectId: string | null): ChatHistorySearchState {
  if (typeof window === "undefined") return EMPTY_HISTORY_SEARCH_STATE;
  try {
    const saved = window.sessionStorage.getItem(
      `unleash.chat.history.search.${projectId ?? "personal"}`,
    );
    return saved && saved.length > 0 ? { input: saved, page: null } : EMPTY_HISTORY_SEARCH_STATE;
  } catch {
    return EMPTY_HISTORY_SEARCH_STATE;
  }
}

function saveHistorySearchInput(projectId: string | null, input: string): void {
  if (typeof window === "undefined") return;
  try {
    const key = `unleash.chat.history.search.${projectId ?? "personal"}`;
    if (input.trim().length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, input);
  } catch {
    /* Non-blocking session storage hint. */
  }
}

function sameAttachmentKeys(
  references: readonly ChatReference[],
  expectedKeys: readonly string[],
): boolean {
  if (references.length !== expectedKeys.length) return false;
  return references.every((ref, idx) => referenceKey(ref.attachment) === expectedKeys[idx]);
}

const MAX_OPEN_PROJECTS = 4;

const FOCUSABLE_DRAWER_SELECTOR =
  'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

function listFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_DRAWER_SELECTOR)).filter(
    (el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true",
  );
}

type TrackedUnknownSend = {
  readonly commandId: string;
  readonly conversationId: string;
  readonly check: "expired" | "historical";
  readonly details: string;
  readonly isolatedDraftBody?: string;
};

type ResolvedSkillMeta = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
};

type SkillParamIssue =
  | { readonly kind: "not_found"; readonly skillId: string }
  | { readonly kind: "error"; readonly skillId: string; readonly message: string };

function referenceRemoveTestId(attachment: ChatAttachment, index: number): string {
  const slug =
    `${attachment.kind}-${attachment.id}${attachment.version ? `-${attachment.version}` : ""}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  return `chat-btn-retirer-ref-${slug || String(index)}`;
}

const CHAT_DRAFTS_STORAGE_KEY = "unleash.chat.drafts.v1";

function loadSavedDrafts(): Map<string, Draft> {
  const result = new Map<string, Draft>();
  if (typeof window === "undefined") return result;
  try {
    const raw = window.sessionStorage.getItem(CHAT_DRAFTS_STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      const body = typeof rec.body === "string" ? rec.body : "";
      const references = Array.isArray(rec.references)
        ? (rec.references as ChatReference[]).filter(
            (item) =>
              Boolean(item) &&
              typeof item.label === "string" &&
              typeof item.description === "string" &&
              Boolean(item.attachment) &&
              typeof item.attachment.kind === "string" &&
              typeof item.attachment.id === "string",
          )
        : [];
      if (body.length > 0 || references.length > 0) {
        result.set(key, { body, references });
      }
    }
  } catch {
    /* Non-blocking session storage hint. */
  }
  return result;
}

function saveDraftsToSession(drafts: ReadonlyMap<string, Draft>): void {
  if (typeof window === "undefined") return;
  try {
    const entries: Record<string, Draft> = {};
    let count = 0;
    for (const [key, value] of drafts.entries()) {
      if (value.body.length > 0 || value.references.length > 0) {
        entries[key] = value;
        count += 1;
      }
    }
    if (count === 0) {
      window.sessionStorage.removeItem(CHAT_DRAFTS_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(CHAT_DRAFTS_STORAGE_KEY, JSON.stringify(entries));
    }
  } catch {
    /* Non-blocking session storage hint. */
  }
}

type PendingThreadNavigation = {
  readonly projectId: string | null;
  readonly threadId: string;
  readonly seq: number;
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
    readonly attachments?: readonly ChatAttachment[];
  }[];
}): string {
  const formatTs = (value: number, exact = false): string => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const local = formatLocalizedLocaleString(date);
    return exact ? `${local} [${date.toISOString()}]` : local;
  };
  const lines: string[] = [
    `# ${title.trim() || "Conversation OVPT Unleash"}`,
    "",
    t("ui.spaces.ChatSpace.date_d_export_p0_52f25c", { p0: formatTs(Date.now()) }),
  ];
  if (modelLabel) {
    lines.push(t("ui.spaces.ChatSpace.modele_actif_p0_64ba67", { p0: modelLabel }));
  }
  lines.push(
    t("ui.spaces.ChatSpace.messages_p0_f44063", { p0: String(messages.length) }),
    "",
    "---",
    "",
  );
  if (messages.length === 0) {
    lines.push(t("ui.spaces.ChatSpace.aucun_message_enregistre_dan_e73e28"), "");
  } else {
    for (const msg of messages) {
      const when = ` · ${formatTs(msg.createdAt, true)}`;
      const safeBody = redactSecretsForAiPrompt(msg.body).redacted;
      lines.push(`## ${msg.speaker}${when}`, "", safeBody, "");
      if (msg.attachments && msg.attachments.length > 0) {
        const attachmentItems = msg.attachments.map(
          (att) => `${att.kind}: ${att.id}${att.version ? ` (v${att.version})` : ""}`,
        );
        lines.push(
          `_${t("ui.spaces.ChatSpace.pieces_jointes_export")} : ${attachmentItems.join(", ")}_`,
          "",
        );
      }
    }
  }
  return lines.join("\n");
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
  useI18n();
  return (
    <div
      className="chat-transcript"
      role="group"
      aria-label={t("ui.spaces.ChatSpace.messages_de_la_conversation_a3618f")}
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
  useI18n();
  const initialMountedProjectRef = useRef<string | null>(props.projectId);
  const [openedProjects, setOpenedProjects] = useState<(string | null)[]>(() =>
    active ? [props.projectId] : [],
  );
  const [allDrafts, setAllDrafts] = useState<Map<string, Draft>>(() =>
    props.demoMode ? new Map() : loadSavedDrafts(),
  );
  const [pendingThreadNavigation, setPendingThreadNavigation] =
    useState<PendingThreadNavigation | null>(null);
  const threadNavSeqRef = useRef(0);
  const [requestScope, setRequestScope] = useState<{ id: number; projectId: string | null } | null>(
    () =>
      active && composeRequest !== undefined
        ? { id: composeRequest, projectId: props.projectId }
        : null,
  );

  useEffect(() => {
    if (props.demoMode) return;
    saveDraftsToSession(allDrafts);
  }, [allDrafts, props.demoMode]);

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

  const { onSelectProject: selectProjectProp } = props;
  const handleCrossProjectConversation = useCallback(
    (targetProjectId: string, targetConversationId: string) => {
      if (!selectProjectProp) return;
      threadNavSeqRef.current += 1;
      setPendingThreadNavigation({
        projectId: targetProjectId,
        threadId: targetConversationId,
        seq: threadNavSeqRef.current,
      });
      selectProjectProp(targetProjectId);
    },
    [selectProjectProp],
  );

  const handleConsumePendingThreadNavigation = useCallback((seq: number) => {
    setPendingThreadNavigation((prev) => (prev?.seq === seq ? null : prev));
  }, []);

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
      useUrlThread={
        projectId === initialMountedProjectRef.current ||
        (initialMountedProjectRef.current === null && projectId !== null)
      }
      allDrafts={allDrafts}
      setAllDrafts={setAllDrafts}
      pendingThreadNavigation={
        pendingThreadNavigation?.projectId === projectId ? pendingThreadNavigation : null
      }
      onConsumePendingThreadNavigation={handleConsumePendingThreadNavigation}
      onNavigateCrossProjectConversation={handleCrossProjectConversation}
      {...(requestScope?.projectId === projectId ? { composeRequest: requestScope.id } : {})}
    />
  ));
}

function ScopedChat(
  props: ChatSpaceProps & {
    useUrlThread?: boolean;
    allDrafts: ReadonlyMap<string, Draft>;
    setAllDrafts: React.Dispatch<React.SetStateAction<Map<string, Draft>>>;
    pendingThreadNavigation: PendingThreadNavigation | null;
    onConsumePendingThreadNavigation: (seq: number) => void;
    onNavigateCrossProjectConversation: (
      targetProjectId: string,
      targetConversationId: string,
    ) => void;
  },
) {
  useI18n();
  const [threadId, setThreadId] = useState<string | null>(() =>
    props.demoMode
      ? null
      : props.pendingThreadNavigation
        ? props.pendingThreadNavigation.threadId
        : (props.useUrlThread ?? true)
          ? (readUrlThreadId() ?? savedThread(props.projectId))
          : savedThread(props.projectId),
  );
  const [attempt, setAttempt] = useState(0);
  const [lastCommit, setLastCommit] = useState<MessageCommit | null>(null);
  const [sentReceipts, setSentReceipts] = useState<Set<string>>(() => new Set());
  const [trackedUnknowns, setTrackedUnknowns] = useState<Map<string, TrackedUnknownSend>>(
    () => new Map(),
  );
  const [isolatedNewQuestionUnknowns, setIsolatedNewQuestionUnknowns] = useState<
    readonly TrackedUnknownSend[]
  >([]);
  const activeRef = useRef(props.active ?? true);
  activeRef.current = props.active ?? true;
  const demoModeRef = useRef(props.demoMode ?? false);
  demoModeRef.current = props.demoMode ?? false;
  const projectIdRef = useRef(props.projectId);
  projectIdRef.current = props.projectId;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const refresh = useCallback(() => {
    setAttempt((next) => next + 1);
  }, []);

  const { setAllDrafts } = props;
  const handleCommit = useCallback(
    (commit: MessageCommit, draftBinding?: ChatSendDraftBinding) => {
      setAllDrafts((previous) => {
        const keyToDelete =
          draftBinding?.draftKey ?? draftStorageKey(projectIdRef.current, commit.conversationId);
        const current = previous.get(keyToDelete);
        if (!current) return previous;
        if (
          draftBinding !== undefined &&
          (current.body.trim() !== draftBinding.body ||
            !sameAttachmentKeys(current.references, draftBinding.attachmentKeys))
        ) {
          return previous;
        }
        const updated = new Map(previous);
        updated.delete(keyToDelete);
        return updated;
      });
      setThreadId(commit.conversationId);
      if (activeRef.current && !demoModeRef.current && typeof window !== "undefined") {
        const parsed = parseUnleashRoute();
        if (parsed.destination === "chat") {
          pushUnleashRoute({
            destination: "chat",
            itemId: commit.conversationId,
            query: queryWithoutSkill(parsed.query),
          });
        }
      }
      setSentReceipts((previous) => new Set(previous).add(commit.receiptId));
      setLastCommit(commit);
      refresh();
    },
    [refresh, setAllDrafts],
  );

  const sender = useChatSend(props.transport, handleCommit, refresh);

  return (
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
      isolatedNewQuestionUnknowns={isolatedNewQuestionUnknowns}
      setIsolatedNewQuestionUnknowns={setIsolatedNewQuestionUnknowns}
      onIsolateUnknownSend={(record) => {
        const currentThread = threadIdRef.current;
        if (currentThread === null) {
          const newDraftKey = draftStorageKey(projectIdRef.current, null);
          props.setAllDrafts((previous) => {
            if (!previous.has(newDraftKey)) return previous;
            const updated = new Map(previous);
            updated.delete(newDraftKey);
            return updated;
          });
          setTrackedUnknowns((prev) => {
            const next = new Map(prev);
            next.set(record.conversationId, record);
            return next;
          });
          setIsolatedNewQuestionUnknowns((prev) => [
            ...prev.filter((item) => item.commandId !== record.commandId),
            record,
          ]);
        } else {
          setTrackedUnknowns((prev) => {
            const next = new Map(prev);
            next.set(currentThread, record);
            return next;
          });
        }
        sender.reset({ forceTerminalUnknown: true });
        setThreadId(null);
        if (activeRef.current && !demoModeRef.current && typeof window !== "undefined") {
          const parsed = parseUnleashRoute();
          if (parsed.destination === "chat") {
            pushUnleashRoute({
              destination: "chat",
              itemId: null,
              query: queryWithoutSkill(parsed.query),
            });
          }
        }
      }}
    />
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
  unifiedMode = false,
  onCreateProject,
  onCreateProjectInline,
  onSelectProject,
  hectorHandoff = null,
  onDismissHectorHandoff,
  aiguardResumeSignal = 0,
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
  isolatedNewQuestionUnknowns,
  setIsolatedNewQuestionUnknowns,
  onIsolateUnknownSend,
  pendingThreadNavigation,
  onConsumePendingThreadNavigation,
  onNavigateCrossProjectConversation,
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
  trackedUnknowns: ReadonlyMap<string, TrackedUnknownSend>;
  setTrackedUnknowns: React.Dispatch<React.SetStateAction<Map<string, TrackedUnknownSend>>>;
  isolatedNewQuestionUnknowns: readonly TrackedUnknownSend[];
  setIsolatedNewQuestionUnknowns: React.Dispatch<
    React.SetStateAction<readonly TrackedUnknownSend[]>
  >;
  onIsolateUnknownSend: (record: TrackedUnknownSend) => void;
  pendingThreadNavigation: PendingThreadNavigation | null;
  onConsumePendingThreadNavigation: (seq: number) => void;
  onNavigateCrossProjectConversation: (
    targetProjectId: string,
    targetConversationId: string,
  ) => void;
}) {
  const { t, locale } = useI18n();
  const [quickstartDismissed, setQuickstartDismissed] = useState<boolean>(() =>
    readChatQuickstartDismissed(),
  );
  const [quickstartCollapsed, setQuickstartCollapsed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(min-width: 1024px)").matches,
  );
  const [isMobileViewport, setIsMobileViewport] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 1023px)").matches,
  );
  const wasNarrowViewportRef = useRef(isMobileViewport);
  const [historySearchState, setHistorySearchState] = useState<ChatHistorySearchState>(() =>
    loadSavedHistorySearch(projectId),
  );
  const [referencesOpen, setReferencesOpen] = useState(false);
  const [skillMetadataById, setSkillMetadataById] = useState<Map<string, ResolvedSkillMeta>>(
    () => new Map(),
  );
  const [skillIssueByKey, setSkillIssueByKey] = useState<Map<string, SkillParamIssue>>(
    () => new Map(),
  );
  const [skillRetryNonce, setSkillRetryNonce] = useState(0);
  const appliedSkillsByKeyRef = useRef<Map<string, Set<string>>>(new Map());
  const inFlightSkillKeyRef = useRef<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<AssistantRequest | null>(null);
  const [modelValidationError, setModelValidationError] = useState<string | null>(null);
  const [enterprisePickerStatus, setEnterprisePickerStatus] = useState<ChatModelPickerStatus>({
    kind: "loading",
  });
  const [localModelOpenRequest, setLocalModelOpenRequest] = useState(0);
  const [openModelOptionsSignal, setOpenModelOptionsSignal] = useState<{
    readonly id: number;
    readonly threadKey: string;
  } | null>(null);
  const [pendingRetryByKey, setPendingRetryByKey] = useState<Map<string, ChatMessage>>(
    () => new Map(),
  );
  const [pendingSuggestionByKey, setPendingSuggestionByKey] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [previousDraftByKey, setPreviousDraftByKey] = useState<Map<string, Draft>>(() => new Map());
  const [exportingMarkdown, setExportingMarkdown] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");
  const [shownCount, setShownCount] = useState(CHAT_PAGE_SIZE);
  const [appliedComposeRequest, setAppliedComposeRequest] = useState<number>();
  const titleId = useId();
  const historyId = useId();
  const noticeId = useId();
  const readOnlyCreateHintId = useId();
  const textbox = useRef<HTMLTextAreaElement>(null);
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const mobileDrawerSheetRef = useRef<HTMLDivElement>(null);
  const mobileCloseButtonRef = useRef<HTMLButtonElement>(null);
  const wasMobileDrawerOpenRef = useRef(false);
  const pendingNewQuestionFocusRef = useRef(false);
  const atTriggerCaretRef = useRef<number | null>(null);
  const focusedComposeRequest = useRef<number | undefined>(undefined);
  const modelControls = useRef<HTMLDivElement>(null);
  const recentMessage = useRef<HTMLElement>(null);
  const openedTail = useRef<string | null>(null);
  const followedMessage = useRef<string | null>(null);
  const lastAnnouncedAssistantRef = useRef<{
    threadId: string | null;
    initialized: boolean;
    messageId: string | null;
    announcementSeq: number;
  }>({
    threadId: null,
    initialized: false,
    messageId: null,
    announcementSeq: 0,
  });
  const transcript = useRef<HTMLDivElement>(null);
  const revealingHistory = useRef(false);
  const senderLockedRef = useRef(sender.locked);
  senderLockedRef.current = sender.locked;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 1023px)");
    const update = () => {
      const isNarrow = mq.matches;
      setIsMobileViewport(isNarrow);
      if (isNarrow && !wasNarrowViewportRef.current) {
        setHistoryOpen(false);
      }
      wasNarrowViewportRef.current = isNarrow;
    };
    if (mq.matches) {
      setIsMobileViewport(true);
      setHistoryOpen(false);
      wasNarrowViewportRef.current = true;
    }
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => {
        mq.removeEventListener("change", update);
      };
    }
    return undefined;
  }, []);

  const mobileDrawerOpen = historyOpen && isMobileViewport;

  useEffect(() => {
    if (!mobileDrawerOpen || typeof document === "undefined") return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHistoryOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const sheet = mobileDrawerSheetRef.current;
      if (!sheet) return;
      const focusables = listFocusableElements(sheet);
      if (focusables.length === 0) {
        event.preventDefault();
        sheet.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const insideSheet = activeEl !== null && sheet.contains(activeEl);
      if (event.shiftKey) {
        if (!insideSheet || activeEl === first) {
          event.preventDefault();
          last?.focus();
        }
      } else if (!insideSheet || activeEl === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileDrawerOpen]);

  const handleHistorySearchChange = useCallback(
    (next: ChatHistorySearchState) => {
      setHistorySearchState(next);
      saveHistorySearchInput(projectId, next.input);
    },
    [projectId],
  );

  const enabled = active && daemonReady && !demoMode;
  // AUI-5217 : distinguer le mode démonstration de l'indisponibilité hors connexion pour l'historique.
  const historyDisabledReason: "demo" | "offline" | null = demoMode
    ? "demo"
    : !daemonReady
      ? "offline"
      : null;
  const currentDraftKey = draftStorageKey(projectId, threadId);
  const setDraft = useCallback(
    (change: (previous: Draft) => Draft) => {
      setAllDrafts((previous) => {
        const updated = new Map(previous);
        updated.set(currentDraftKey, change(previous.get(currentDraftKey) ?? EMPTY_DRAFT));
        return updated;
      });
    },
    [currentDraftKey, setAllDrafts],
  );
  const draft = allDrafts.get(currentDraftKey) ?? EMPTY_DRAFT;
  const pendingRetryMessage = pendingRetryByKey.get(currentDraftKey) ?? null;
  const pendingSuggestionBody = pendingSuggestionByKey.get(currentDraftKey) ?? null;
  const previousDraftSnapshot = previousDraftByKey.get(currentDraftKey) ?? null;
  const skillIssue = skillIssueByKey.get(currentDraftKey) ?? null;
  const activeSkillRef = useMemo(
    () => draft.references.find((ref) => ref.attachment.kind === "skill_version") ?? null,
    [draft.references],
  );
  const activeSkill = useMemo<ResolvedSkillMeta | null>(() => {
    if (!activeSkillRef) return null;
    const cached = skillMetadataById.get(activeSkillRef.attachment.id);
    if (cached) return cached;
    return {
      id: activeSkillRef.attachment.id,
      name: activeSkillRef.label,
      description: activeSkillRef.description,
      version: activeSkillRef.attachment.version ?? "",
    };
  }, [activeSkillRef, skillMetadataById]);

  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isEnterpriseMode =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const isRemoteMode = isRemoteRuntimeSession(runtime);
  const requiresProjectScope =
    isEnterpriseMode ||
    isRemoteMode ||
    (runtime.dataWorkspaceScope !== null && runtime.dataWorkspaceScope !== undefined);
  const canReadThread = enabled && (!requiresProjectScope || projectId !== null);

  const {
    reading,
    hasOlderPages,
    olderCursor,
    loadingOlderPages,
    olderPagesError,
    loadOlderPages,
  } = useChatThread(transport, projectId, canReadThread ? threadId : null, attempt);
  const detail = latestThread(reading);
  const visibleReading =
    detail && reading.state !== "ready" ? { state: "ready" as const, data: detail } : reading;
  const generating = detail?.turns.some(isGenerating) ?? false;
  const conversation = detail?.conversation ?? null;
  const [inlineMissionReplyUnlocked, setInlineMissionReplyUnlocked] = useState(false);
  const [j0ProjectName, setJ0ProjectName] = useState("");
  const [j0ProjectBusy, setJ0ProjectBusy] = useState(false);
  const [damPublishStatus, setDamPublishStatus] = useState<{
    readonly threadId: string;
    readonly text: string;
    readonly scribeUrl: string | null;
  } | null>(null);
  const [damPublishBusy, setDamPublishBusy] = useState(false);
  const damPublishGenRef = useRef(0);
  const consumedRouteComposeRef = useRef<string | null>(null);
  const consumedRouteDocRef = useRef<string | null>(null);
  const consumedHectorHandoffNonceRef = useRef<number | null>(null);
  const lastAiguardResumeRef = useRef<number>(aiguardResumeSignal);

  useEffect(() => {
    setInlineMissionReplyUnlocked(false);
    damPublishGenRef.current += 1;
    setDamPublishBusy(false);
    setDamPublishStatus((prev) => (prev && prev.threadId === threadId ? prev : null));
  }, [threadId]);

  useEffect(() => {
    if (
      hectorHandoff &&
      hectorHandoff.prompt &&
      consumedHectorHandoffNonceRef.current !== hectorHandoff.nonce
    ) {
      consumedHectorHandoffNonceRef.current = hectorHandoff.nonce;
      setDraft((prev) =>
        prev.body.trim().length > 0 ? prev : { ...prev, body: hectorHandoff.prompt ?? "" },
      );
    }
  }, [hectorHandoff, setDraft]);

  useEffect(() => {
    if (aiguardResumeSignal > lastAiguardResumeRef.current) {
      lastAiguardResumeRef.current = aiguardResumeSignal;
      refresh();
    }
  }, [aiguardResumeSignal, refresh]);

  const isMissionThread = Boolean(conversation?.missionId);
  const readOnlyThread =
    readOnlySession ||
    (conversation !== null &&
      ((conversation.missionId !== null && !inlineMissionReplyUnlocked) ||
        conversation.state !== "open"));
  const readOnlyThreadRef = useRef(readOnlyThread);
  readOnlyThreadRef.current = readOnlyThread;

  // AUI-5218 : transférer le focus dans le volet mobile à l'ouverture et le restaurer au déclencheur à la fermeture.
  useLayoutEffect(() => {
    if (mobileDrawerOpen) {
      if (!wasMobileDrawerOpenRef.current) {
        wasMobileDrawerOpenRef.current = true;
        const sheet = mobileDrawerSheetRef.current;
        if (!sheet) return;
        const closeBtn = mobileCloseButtonRef.current;
        if (closeBtn && !closeBtn.disabled) {
          closeBtn.focus();
          return;
        }
        const firstFocusable = listFocusableElements(sheet)[0];
        if (firstFocusable) {
          firstFocusable.focus();
        } else {
          sheet.focus();
        }
      }
      return;
    }
    if (wasMobileDrawerOpenRef.current) {
      wasMobileDrawerOpenRef.current = false;
      if (pendingNewQuestionFocusRef.current) {
        pendingNewQuestionFocusRef.current = false;
        if (textbox.current && !textbox.current.readOnly && !readOnlyThreadRef.current) {
          textbox.current.focus();
          return;
        }
      }
      historyToggleRef.current?.focus();
    }
  }, [mobileDrawerOpen]);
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
  const trackedUnknownForThread =
    threadId !== null ? (trackedUnknowns.get(threadId) ?? null) : null;

  useEffect(() => {
    if (lastAnnouncedAssistantRef.current.threadId !== threadId) {
      lastAnnouncedAssistantRef.current = {
        threadId,
        initialized: false,
        messageId: null,
        announcementSeq: 0,
      };
    }
    if (threadId === null || reading.state !== "ready" || detail === undefined) {
      return;
    }
    const lastAssistant = [...detail.messages].reverse().find((msg) => msg.author === "assistant");
    const lastAssistantId = lastAssistant?.id ?? null;
    if (!lastAnnouncedAssistantRef.current.initialized) {
      lastAnnouncedAssistantRef.current = {
        threadId,
        initialized: true,
        messageId: lastAssistantId,
        announcementSeq: 0,
      };
      return;
    }
    if (
      lastAssistantId !== null &&
      lastAnnouncedAssistantRef.current.messageId !== lastAssistantId
    ) {
      const nextSeq = lastAnnouncedAssistantRef.current.announcementSeq + 1;
      const assistantCount = detail.messages.filter((msg) => msg.author === "assistant").length;
      const turnNumber = Math.max(assistantCount, nextSeq);
      const snippet = lastAssistant?.body.replace(/\s+/g, " ").trim().slice(0, 60) ?? "";
      lastAnnouncedAssistantRef.current = {
        threadId,
        initialized: true,
        messageId: lastAssistantId,
        announcementSeq: nextSeq,
      };
      setLiveAnnouncement(
        snippet.length > 0
          ? translate("ui.spaces.ChatSpace.nouvelle_reponse_de_l_assist_914a09", {
              p0: String(turnNumber),
              p1: String(nextSeq),
              p2: snippet,
            })
          : translate("ui.spaces.ChatSpace.nouvelle_reponse_de_l_assist_283d3c", {
              p0: String(turnNumber),
              p1: String(nextSeq),
            }),
      );
    }
  }, [detail, reading.state, threadId]);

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
        if (senderLockedRef.current) {
          replaceUnleashRoute({
            destination: "chat",
            itemId: threadIdRef.current,
            query: queryWithoutSkill(parsed.query),
          });
          setLiveAnnouncement(translate("ui.spaces.ChatSpace.changement_de_fil_suspendu_v_4463c2"));
          return;
        }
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
    if (!active || demoMode || typeof window === "undefined") {
      return;
    }
    const targetDraftKey = draftStorageKey(projectId, threadId);

    const applyRoutePrefillFromLocation = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination !== "chat") return;

      const rawCompose = parsed.query.get("compose");
      const composeValue = rawCompose && rawCompose.trim().length > 0 ? rawCompose : null;
      if (composeValue !== null && consumedRouteComposeRef.current !== composeValue) {
        consumedRouteComposeRef.current = composeValue;
        setAllDrafts((previous) => {
          const current = previous.get(targetDraftKey) ?? EMPTY_DRAFT;
          if (current.body.trim().length > 0 && current.body.trim() !== composeValue.trim()) {
            setPendingSuggestionByKey((prevPending) => {
              const nextPending = new Map(prevPending);
              nextPending.set(targetDraftKey, composeValue);
              return nextPending;
            });
            return previous;
          }
          if (current.body === composeValue) return previous;
          const updated = new Map(previous);
          updated.set(targetDraftKey, { ...current, body: composeValue });
          return updated;
        });
      } else if (composeValue === null) {
        consumedRouteComposeRef.current = null;
      }

      const rawDoc = parsed.query.get("doc");
      const rawQ = parsed.query.get("q");
      const docId = rawDoc && rawDoc.trim().length > 0 ? rawDoc.trim() : null;
      const qText = rawQ && rawQ.trim().length > 0 ? rawQ.trim() : null;
      const docToken = docId || qText ? `${docId ?? ""}::${qText ?? ""}` : null;
      if (docToken !== null && consumedRouteDocRef.current !== docToken) {
        consumedRouteDocRef.current = docToken;
        setAllDrafts((previous) => {
          const current = previous.get(targetDraftKey) ?? EMPTY_DRAFT;
          let nextBody = current.body;
          let nextRefs = current.references;
          if (docId !== null) {
            const docRef: ChatReference = {
              label: qText ?? docId,
              description: translate("ui.spaces.chat.ChatReferencePicker.connaissance_singulier"),
              attachment: { kind: "document", id: docId },
            };
            const key = referenceKey(docRef.attachment);
            if (!nextRefs.some((item) => referenceKey(item.attachment) === key)) {
              nextRefs = [...nextRefs, docRef];
            }
          }
          if (qText !== null) {
            if (current.body.trim().length > 0 && current.body.trim() !== qText) {
              setPendingSuggestionByKey((prevPending) => {
                const nextPending = new Map(prevPending);
                nextPending.set(targetDraftKey, qText);
                return nextPending;
              });
            } else {
              nextBody = qText;
            }
          }
          if (nextBody === current.body && nextRefs === current.references) return previous;
          const updated = new Map(previous);
          updated.set(targetDraftKey, { body: nextBody, references: nextRefs });
          return updated;
        });
      } else if (docToken === null) {
        consumedRouteDocRef.current = null;
      }
    };

    applyRoutePrefillFromLocation();
    window.addEventListener("popstate", applyRoutePrefillFromLocation);
    return () => {
      window.removeEventListener("popstate", applyRoutePrefillFromLocation);
    };
  }, [active, demoMode, projectId, setAllDrafts, threadId]);

  useEffect(() => {
    if (!active || typeof window === "undefined") {
      return;
    }
    const controller = new AbortController();
    const targetDraftKey = draftStorageKey(projectId, threadId);

    const applySkillFromLocation = (): void => {
      const skillParam = readUrlSkillParam();
      if (!skillParam) {
        return;
      }
      const appliedForThread = appliedSkillsByKeyRef.current.get(targetDraftKey);
      if (appliedForThread?.has(skillParam)) {
        return;
      }
      const inFlightToken = `${targetDraftKey}::${skillParam}`;
      if (inFlightSkillKeyRef.current === inFlightToken) {
        return;
      }
      inFlightSkillKeyRef.current = inFlightToken;
      const initialFocusEl = typeof document !== "undefined" ? document.activeElement : null;

      const attachSkillChoice = (entry: ResolvedSkillMeta): void => {
        setSkillMetadataById((prev) => {
          const next = new Map(prev);
          next.set(entry.id, entry);
          return next;
        });
        setSkillIssueByKey((prev) => {
          if (!prev.has(targetDraftKey)) return prev;
          const next = new Map(prev);
          next.delete(targetDraftKey);
          return next;
        });
        const ref: ChatReference = {
          label: entry.name,
          description:
            entry.description ||
            translate("ui.spaces.ChatSpace.competence_synchronisee_aifm_6002d1"),
          attachment: {
            kind: "skill_version",
            id: entry.id,
            ...(entry.version ? { version: entry.version } : {}),
          },
        };
        const refKey = referenceKey(ref.attachment);
        setAllDrafts((previous) => {
          const updated = new Map(previous);
          const current = previous.get(targetDraftKey) ?? EMPTY_DRAFT;
          if (!current.references.some((item) => referenceKey(item.attachment) === refKey)) {
            updated.set(targetDraftKey, {
              ...current,
              references: [...current.references, ref],
            });
          }
          return updated;
        });
        const threadSet = appliedSkillsByKeyRef.current.get(targetDraftKey) ?? new Set<string>();
        threadSet.add(skillParam);
        appliedSkillsByKeyRef.current.set(targetDraftKey, threadSet);
        clearUrlSkillParam();
        setLiveAnnouncement(
          translate("ui.spaces.ChatSpace.competence_p0_ajoutee_a_la_q_5827fa", { p0: entry.name }),
        );
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (
          activeEl === initialFocusEl ||
          activeEl === null ||
          activeEl === document.body ||
          activeEl === textbox.current
        ) {
          textbox.current?.focus();
        }
      };

      void fetchSyncedSkills({ signal: controller.signal })
        .then((catalog) => {
          if (controller.signal.aborted) return;
          inFlightSkillKeyRef.current = null;
          const found: SyncedSkillEntry | undefined = catalog.skills.find(
            (item) => item.id === skillParam,
          );
          if (!found || found.version.trim().length === 0) {
            setSkillIssueByKey((prev) => {
              const next = new Map(prev);
              next.set(targetDraftKey, { kind: "not_found", skillId: skillParam });
              return next;
            });
            return;
          }
          attachSkillChoice({
            id: found.id,
            name: found.name,
            description: found.description,
            version: found.version,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          inFlightSkillKeyRef.current = null;
          setSkillIssueByKey((prev) => {
            const next = new Map(prev);
            next.set(targetDraftKey, {
              kind: "error",
              skillId: skillParam,
              message:
                err instanceof Error
                  ? err.message
                  : translate("ui.spaces.ChatSpace.impossible_de_consulter_le_c_0561c8"),
            });
            return next;
          });
        });
    };

    applySkillFromLocation();
    window.addEventListener("popstate", applySkillFromLocation);
    return () => {
      controller.abort();
      inFlightSkillKeyRef.current = null;
      window.removeEventListener("popstate", applySkillFromLocation);
    };
  }, [active, projectId, setAllDrafts, skillRetryNonce, threadId]);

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
    if (next === null && readOnlySession) return;
    changeThread(next);
    if (isMobileViewport && historyOpen) {
      pendingNewQuestionFocusRef.current = next === null;
      setHistoryOpen(false);
      return;
    }
    if (next === null) textbox.current?.focus();
  }

  function selectConversationFromHistory(conversationId: string, targetProjectId: string | null) {
    if (sender.locked) return;
    if (targetProjectId !== null && targetProjectId !== projectId && onSelectProject) {
      if (isMobileViewport && historyOpen) {
        setHistoryOpen(false);
      }
      onNavigateCrossProjectConversation(targetProjectId, conversationId);
      return;
    }
    selectThread(conversationId);
  }

  const { locked: senderLocked, reset: resetSender } = sender;

  const changeThread = useCallback(
    (next: string | null) => {
      damPublishGenRef.current += 1;
      setDamPublishBusy(false);
      setDamPublishStatus(null);
      setThreadId(next);
      setExportError(null);
      setOpenModelOptionsSignal(null);
      if (active && !demoMode && typeof window !== "undefined") {
        const parsed = parseUnleashRoute();
        pushUnleashRoute({
          destination: "chat",
          itemId: next,
          query: queryWithoutSkill(parsed.query),
        });
      }
      setShownCount(CHAT_PAGE_SIZE);
      openedTail.current = null;
      followedMessage.current = null;
      resetSender();
    },
    [active, demoMode, resetSender, setThreadId],
  );

  useEffect(() => {
    if (!active || !pendingThreadNavigation || senderLocked) return;
    const { threadId: targetThreadId, seq } = pendingThreadNavigation;
    if (threadIdRef.current !== targetThreadId) {
      changeThread(targetThreadId);
    }
    onConsumePendingThreadNavigation(seq);
  }, [
    active,
    changeThread,
    onConsumePendingThreadNavigation,
    pendingThreadNavigation,
    senderLocked,
  ]);

  function removeSkillFromCurrentDraft(skillId: string) {
    if (sender.locked) return;
    setDraft((previous) => ({
      ...previous,
      references: previous.references.filter(
        (ref) => !(ref.attachment.kind === "skill_version" && ref.attachment.id === skillId),
      ),
    }));
    const appliedSet = appliedSkillsByKeyRef.current.get(currentDraftKey);
    appliedSet?.delete(skillId);
    setSkillIssueByKey((prev) => {
      if (!prev.has(currentDraftKey)) return prev;
      const next = new Map(prev);
      next.delete(currentDraftKey);
      return next;
    });
    clearUrlSkillParam();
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
      setPendingSuggestionByKey((prev) => {
        const next = new Map(prev);
        next.set(currentDraftKey, body);
        return next;
      });
      return;
    }
    setPendingSuggestionByKey((prev) => {
      if (!prev.has(currentDraftKey)) return prev;
      const next = new Map(prev);
      next.delete(currentDraftKey);
      return next;
    });
    setDraft((previous) => ({ ...previous, body }));
    textbox.current?.focus();
  }

  function applyRetryDraft(original: ChatMessage) {
    setPreviousDraftByKey((prev) => {
      const next = new Map(prev);
      if (draft.body.trim().length > 0 || draft.references.length > 0) {
        next.set(currentDraftKey, draft);
      } else {
        next.delete(currentDraftKey);
      }
      return next;
    });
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
            label:
              REFERENCE_LABELS.get(attachment.kind) ??
              t("ui.components.charts.ModelCostComparisonChart.reference_f8130b"),
            description:
              REFERENCE_LABELS.get(attachment.kind) ??
              t("ui.spaces.ChatSpace.element_joint_574096"),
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
      setPendingRetryByKey((prev) => {
        const next = new Map(prev);
        next.set(currentDraftKey, original);
        return next;
      });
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
    const trimmedBody = draft.body.trim();
    const attachments = draft.references.map(({ attachment }) => attachment);
    sender.submit({
      projectId,
      conversationId: threadId ?? newUuid(),
      revision: conversation?.revision ?? 0,
      body: trimmedBody,
      attachments,
      assistantRequest: selectedModel,
      draftBinding: {
        draftKey: currentDraftKey,
        body: trimmedBody,
        attachmentKeys: draft.references.map((ref) => referenceKey(ref.attachment)),
      },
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

  let noticeText: string | null =
    modelValidationError !== null
      ? modelValidationError
      : selectedModel === null
        ? isEnterpriseMode
          ? enterprisePickerStatus.kind === "loading"
            ? t("ui.spaces.ChatSpace.chargement_du_modele_entrepr_7a0eed")
            : enterprisePickerStatus.kind === "ready"
              ? t("ui.spaces.ChatSpace.choisissez_un_modele_entrepr_4ccc5a")
              : enterprisePickerStatus.reason
          : t("ui.spaces.ChatSpace.choisissez_un_modele_pour_re_3cc5b6")
        : null;
  if (demoMode)
    noticeText = isRemoteMode
      ? t("ui.spaces.ChatSpace.apercu_demo_connectez_le_ser_9edf1f")
      : t("ui.spaces.ChatSpace.apercu_demo_connectez_le_ser_e33108");
  else if (!enabled)
    noticeText = isRemoteMode
      ? t("ui.spaces.ChatSpace.connexion_au_service_de_l_es_a1a593")
      : "Connectez le service local pour envoyer un message.";
  else if (conversation?.missionId) noticeText = "Poursuivez ce fil depuis Missions.";
  else if (readOnlySession)
    noticeText = t("ui.spaces.ChatSpace.session_en_lecture_seule_l_e_76171e");
  else if (readOnlyThread)
    noticeText = t("ui.spaces.ChatSpace.cette_conversation_est_archi_ec663c");
  else if (sender.locked) noticeText = t("ui.spaces.ChatSpace.envoi_en_cours_ou_en_attente_e89b8b");
  else if (generating) noticeText = t("ui.spaces.ChatSpace.reponse_de_l_assistant_en_co_df15bb");
  const showEnterpriseActionButton =
    enabled &&
    !readOnlyThread &&
    !sender.locked &&
    !generating &&
    isEnterpriseMode &&
    selectedModel === null &&
    enterprisePickerStatus.kind !== "loading";
  const pinnedProfile = detail?.turns.at(-1);
  const hasExportableMessages = messageCount > 0;
  const canExportMarkdown =
    threadId !== null &&
    reading.state === "ready" &&
    detail !== undefined &&
    hasExportableMessages &&
    !exportingMarkdown;
  const effectiveModelOpenRequest =
    (modelSwitchRequest ?? 0) + localModelOpenRequest > 0
      ? (modelSwitchRequest ?? 0) + localModelOpenRequest
      : undefined;

  async function collectFullTranscriptMarkdown(): Promise<{
    readonly title: string;
    readonly markdown: string;
  } | null> {
    if (threadId === null || reading.state !== "ready" || detail === undefined) {
      return null;
    }
    let allMessages = detail.messages;
    let allTurns = detail.turns;
    let exportConversation = detail.conversation;

    if (hasOlderPages && olderCursor !== null) {
      const olderPages: ReturnType<typeof conversationDetail>[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = olderCursor;
      while (cursor !== null) {
        if (seenCursors.has(cursor)) {
          throw new Error(t("ui.spaces.ChatSpace.curseur_de_pagination_repete_4e426e"));
        }
        seenCursors.add(cursor);
        const { result } = await transport.executeQuery("GetConversation", {
          project_id: projectId,
          payload: {
            conversation_id: threadId,
            page_size: CHAT_PAGE_SIZE,
            opaque_cursor: cursor,
          },
        });
        const page = conversationDetail(result);
        if (page.conversation.id !== threadId || page.conversation.projectId !== projectId) {
          throw new Error(t("ui.spaces.ChatSpace.la_conversation_exportee_ne__afdead"));
        }
        olderPages.unshift(page);
        exportConversation = page.conversation;
        cursor = page.next !== null && page.next.startsWith("tail_before_") ? page.next : null;
      }
      const mergedMessages = new Map<string, ChatMessage>();
      const mergedTurns = new Map<string, AssistantTurn>();
      for (const page of olderPages) {
        for (const msg of page.messages) mergedMessages.set(msg.id, msg);
        for (const turn of page.turns) mergedTurns.set(turn.id, turn);
      }
      for (const msg of detail.messages) mergedMessages.set(msg.id, msg);
      for (const turn of detail.turns) mergedTurns.set(turn.id, turn);
      allMessages = [...mergedMessages.values()];
      allTurns = [...mergedTurns.values()];
    }

    const turnsByResp = new Map<string, AssistantTurn>();
    for (const turn of allTurns) {
      if (turn.responseMessageId) {
        turnsByResp.set(turn.responseMessageId, turn);
      }
    }
    const title = conversationLabel(exportConversation);
    const messages = allMessages.map((msg) => {
      const relatedTurn = turnsByResp.get(msg.id);
      const isAssistant = msg.author === "assistant" || msg.author === "agent";
      const isSystem = msg.author === "system";
      const isMine =
        (msg.receiptId !== null && sentReceipts.has(msg.receiptId)) ||
        (operatorUid !== null && msg.author === `uid:${String(operatorUid)}`);
      const participantDetail = formatParticipantDetail(msg.author);
      const speaker = isAssistant
        ? `Assistant${relatedTurn?.model ? ` (${relatedTurn.model})` : ""}`
        : isSystem
          ? t("ui.spaces.ChatSpace.systeme_62d095")
          : isMine
            ? "Vous"
            : participantDetail
              ? `Participant (${participantDetail})`
              : "Participant";
      return {
        speaker,
        body: msg.body,
        createdAt: msg.createdAt,
        attachments: msg.attachments,
      };
    });
    const markdown = formatTranscriptExportMarkdown({
      title,
      modelLabel: allTurns.at(-1)?.model ?? pinnedProfile?.model ?? null,
      messages,
    });
    return { title, markdown };
  }

  async function exportCurrentChatMarkdown() {
    if (
      threadId === null ||
      reading.state !== "ready" ||
      detail === undefined ||
      exportingMarkdown
    ) {
      return;
    }
    setExportError(null);
    let built: { readonly title: string; readonly markdown: string } | null = null;
    if (hasOlderPages && olderCursor !== null) {
      setExportingMarkdown(true);
    }
    try {
      built = await collectFullTranscriptMarkdown();
    } catch {
      setExportError(t("ui.spaces.ChatSpace.impossible_de_recuperer_tout_8870d7"));
      return;
    } finally {
      setExportingMarkdown(false);
    }
    if (!built) return;
    const downloaded = downloadMarkdownFile(
      `unleash-chat-${sanitizeFilenameSegment(built.title, "session")}.md`,
      built.markdown,
    );
    if (!downloaded) {
      setExportError(t("ui.spaces.ChatSpace.export_telechargement_echoue"));
    }
  }

  return (
    <section
      className="chat-space"
      aria-labelledby={titleId}
      data-history={historyOpen && !isMobileViewport}
      hidden={!active}
    >
      <header
        className="chat-bar"
        {...(mobileDrawerOpen ? { inert: true, "aria-hidden": true } : {})}
        data-testid="chat-nav-nouvelle-question-exporter-l"
      >
        <Button
          ref={historyToggleRef}
          className="chat-text-button chat-history-toggle"
          aria-label={t("ui.spaces.ChatSpace.historique_34f3a0")}
          aria-expanded={historyOpen}
          {...(historyOpen ? { "aria-controls": historyId } : {})}
          onPress={() => {
            setHistoryOpen((open) => !open);
          }}
          data-testid={active ? "chat-btn-historique" : "chat-btn-historique-inactive"}
        >
          <PanelLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>{t("ui.spaces.ChatSpace.historique_34f3a0")}</span>
        </Button>
        {!historyOpen ? (
          <div className="chat-inline">
            <Button
              className="control-button"
              isDisabled={sender.locked || readOnlySession}
              {...(readOnlySession ? { "aria-describedby": readOnlyCreateHintId } : {})}
              onPress={() => {
                selectThread(null);
              }}
              data-testid="chat-btn-nouvelle-question"
            >
              <Icon name="plus" /> {t("ui.spaces.ChatSpace.nouvelle_question_d06813")}{" "}
            </Button>
            {readOnlySession ? (
              <span id={readOnlyCreateHintId} className="chat-muted chat-readonly-hint">
                {t("ui.spaces.ChatSpace.creation_desactivee_en_lectu_af928e")}{" "}
              </span>
            ) : null}
          </div>
        ) : null}
        {hasExportableMessages ? (
          <Button
            className="chat-text-button"
            data-testid={active ? "chat-export-markdown" : "chat-export-markdown-inactive"}
            aria-label={
              exportingMarkdown
                ? "Export de la conversation en cours"
                : t("ui.spaces.ChatSpace.exporter_la_conversation_en__4877f9")
            }
            isDisabled={!canExportMarkdown}
            onPress={() => {
              void exportCurrentChatMarkdown();
            }}
          >
            <Download size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>
              {exportingMarkdown ? "Export en cours…" : t("ui.spaces.ChatSpace.exporter_md_98fea6")}
            </span>
          </Button>
        ) : null}
      </header>
      {mobileDrawerOpen ? (
        <div
          className="chat-history-mobile-backdrop"
          data-testid="chat-history-mobile-drawer"
          role="dialog"
          aria-modal="true"
          aria-label={t("ui.spaces.ChatSpace.conversations_recentes_52d3a7")}
        >
          <div ref={mobileDrawerSheetRef} className="chat-history-mobile-sheet" tabIndex={-1}>
            <ChatHistory
              id={historyId}
              transport={transport}
              projectId={projectId}
              activeId={threadId}
              enabled={enabled}
              disabledReason={historyDisabledReason}
              selectionLocked={sender.locked}
              canCreate={!readOnlySession}
              refresh={attempt}
              searchState={historySearchState}
              onSearchStateChange={handleHistorySearchChange}
              onSelect={selectThread}
              onSelectConversation={selectConversationFromHistory}
              {...(onSelectProject ? { onSelectProject } : {})}
              onNew={() => {
                selectThread(null);
              }}
              onClose={() => {
                setHistoryOpen(false);
              }}
              closeButtonRef={mobileCloseButtonRef}
            />
          </div>
          <button
            type="button"
            className="chat-history-mobile-scrim"
            tabIndex={-1}
            aria-label={t("ui.spaces.ChatSpace.fermer_l_historique_19966f")}
            onClick={() => {
              setHistoryOpen(false);
            }}
            data-testid="chat-btn-fermer-l-historique"
          />
        </div>
      ) : historyOpen ? (
        <ChatHistory
          id={historyId}
          transport={transport}
          projectId={projectId}
          activeId={threadId}
          enabled={enabled}
          disabledReason={historyDisabledReason}
          selectionLocked={sender.locked}
          canCreate={!readOnlySession}
          refresh={attempt}
          searchState={historySearchState}
          onSearchStateChange={handleHistorySearchChange}
          onSelect={selectThread}
          onSelectConversation={selectConversationFromHistory}
          {...(onSelectProject ? { onSelectProject } : {})}
          onNew={() => {
            selectThread(null);
          }}
        />
      ) : null}
      <div
        className="chat-main"
        {...(mobileDrawerOpen ? { inert: true, "aria-hidden": true } : {})}
      >
        {hectorHandoff ? (
          <div
            className="space-receipt-card space-actions"
            role="region"
            data-testid="hector-handoff-banner"
          >
            <div>
              <strong>
                {t("m321.hector.handoffTitle", {
                  id: hectorHandoff.missionId ? `#${hectorHandoff.missionId.slice(0, 8)}` : "",
                })}
              </strong>
              <span className="space-muted"> — {t("m321.hector.handoffSubtitle")}</span>
            </div>
            <div className="space-actions">
              {hectorHandoff.returnUrl ? (
                <a
                  href={hectorHandoff.returnUrl}
                  rel="noopener noreferrer"
                  className="control-button control-button-primary"
                  data-testid="hector-handoff-return-link"
                >
                  {t("m321.hector.returnMission")}
                </a>
              ) : null}
              {onDismissHectorHandoff ? (
                <Button
                  className="control-button"
                  onPress={onDismissHectorHandoff}
                  data-testid="chat-btn-close"
                >
                  {t("shell.close")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
        {damPublishStatus && threadId !== null && damPublishStatus.threadId === threadId ? (
          <div
            className="space-receipt-card space-actions"
            role="status"
            data-testid="chat-dam-publish-status"
          >
            <span>{damPublishStatus.text}</span>
            {damPublishStatus.scribeUrl ? (
              <a
                href={damPublishStatus.scribeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="control-button control-button-primary"
                data-testid="chat-dam-open-scribe"
              >
                {t("m321.dam.openInScribe")}
              </a>
            ) : null}
          </div>
        ) : null}
        {exportError ? (
          <div className="chat-feedback" role="alert" data-testid="chat-export-error">
            <p>{exportError}</p>
            <Button
              className="chat-text-button"
              onPress={() => {
                void exportCurrentChatMarkdown();
              }}
              data-testid="chat-btn-reessayer-l-export"
            >
              {t("ui.spaces.ChatSpace.reessayer_l_export_9efbb6")}{" "}
            </Button>
          </div>
        ) : null}
        {threadId === null ? (
          <div className="chat-welcome" data-tour="unleash-welcome-chat">
            <h1 id={titleId}>{t("nav.dest.chat")}</h1>
            <p className="chat-welcome-subtitle">
              {t("ui.spaces.ChatSpace.posez_une_question_sur_votre_836c5d")}{" "}
            </p>
            <div
              className="chat-intentions"
              role="group"
              aria-label={t("ui.spaces.ChatSpace.suggestions_de_questions_406d72")}
            >
              {INTENTIONS.map((intention, index) => {
                const opensOtherSpace = "journey" in intention && Boolean(onOpenJourney);
                const hintId = `${titleId}-intention-${String(index)}`;
                const destinationText = opensOtherSpace
                  ? intention.journey === "workflows"
                    ? t("ui.spaces.ChatSpace.ouvrir_workflows_d04f61")
                    : t("ui.spaces.ChatSpace.ouvrir_missions_abc7b9")
                  : t("ui.spaces.ChatSpace.preremplir_506986");
                const srDescription = opensOtherSpace
                  ? intention.journey === "workflows"
                    ? t("ui.spaces.ChatSpace.ouvre_l_espace_workflows_c21647")
                    : t("ui.spaces.ChatSpace.ouvre_l_espace_missions_echa_1e3df2")
                  : t("ui.spaces.ChatSpace.preremplit_la_zone_de_redact_d7c00f");
                return (
                  <span key={intention.label} className="chat-intention-wrapper">
                    <Button
                      className={
                        opensOtherSpace
                          ? "chat-intention chat-intention-navigate"
                          : "chat-intention chat-intention-prefill"
                      }
                      data-action={opensOtherSpace ? "navigate" : "prefill"}
                      aria-describedby={hintId}
                      isDisabled={sender.locked || (!("journey" in intention) && readOnlyThread)}
                      onPress={() => {
                        if ("journey" in intention && onOpenJourney)
                          onOpenJourney(intention.journey);
                        else if (!readOnlyThread) startWith(intention.body);
                      }}
                      data-testid="chat-btn-item-l1789"
                    >
                      <span>{intention.label}</span>
                      <span className="chat-intention-scope" aria-hidden="true">
                        {destinationText}
                      </span>
                      {opensOtherSpace ? (
                        <Icon name="arrow-up-right" />
                      ) : (
                        <PenLine size={15} strokeWidth={1.75} aria-hidden="true" />
                      )}
                    </Button>
                    <span id={hintId} className="sr-only">
                      {srDescription}
                    </span>
                  </span>
                );
              })}
            </div>
            {enabled && selectedModel === null && !isEnterpriseMode ? (
              <div className="chat-welcome-model-tip">
                <span>{t("ui.spaces.ChatSpace.selectionnez_ou_configurez_u_52473d")}</span>
                <Button
                  className="control-button"
                  onPress={onConfigureModel}
                  data-testid="chat-btn-gerer-les-profils-de-modeles"
                >
                  {t("ui.spaces.ChatSpace.gerer_les_profils_de_modeles_b6f34e")}{" "}
                </Button>
              </div>
            ) : null}
            {(unifiedMode || isEnterpriseMode) && !readOnlySession && !quickstartDismissed ? (
              <section
                className="chat-j0-quickstart"
                aria-label={t("chat.quickstart.title")}
                data-testid="chat-j0-quickstart"
              >
                <div className="chat-j0-quickstart-head">
                  <div className="chat-j0-quickstart-title-group">
                    <h2>{t("chat.quickstart.title")}</h2>
                    <span className="space-muted">{t("chat.quickstart.subtitle")}</span>
                  </div>
                  <div className="chat-j0-quickstart-controls">
                    <Button
                      className="control-button"
                      data-testid="chat-quickstart-toggle"
                      aria-expanded={!quickstartCollapsed}
                      onPress={() => {
                        setQuickstartCollapsed((current) => !current);
                      }}
                    >
                      {quickstartCollapsed
                        ? t("chat.quickstart.expand")
                        : t("chat.quickstart.collapse")}
                    </Button>
                    {active ? (
                      <Button
                        className="control-button"
                        data-testid="chat-quickstart-dismiss"
                        onPress={() => {
                          writeChatQuickstartDismissed(true);
                          setQuickstartDismissed(true);
                        }}
                      >
                        {t("chat.quickstart.dismiss")}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {!quickstartCollapsed ? (
                  <ol className="chat-j0-quickstart-steps">
                    <li
                      className="chat-j0-quickstart-step"
                      data-done={projectId !== null}
                      data-testid="chat-quickstart-step-project"
                    >
                      <div>
                        <div className="chat-j0-quickstart-step-head">
                          <span className="chat-j0-quickstart-index" aria-hidden="true">
                            {projectId !== null ? <Icon name="check" /> : "1"}
                          </span>
                          <strong>{t("chat.quickstart.step1Title")}</strong>
                        </div>
                        <p>
                          {projectId !== null
                            ? t("chat.quickstart.step1Done")
                            : t("chat.quickstart.step1Todo")}
                        </p>
                      </div>
                      <div className="chat-j0-quickstart-actions">
                        <Button
                          className="control-button"
                          onPress={() => {
                            const trigger = document.querySelector<HTMLButtonElement>(
                              '[data-testid="shell-context-trigger"]',
                            );
                            const input = document.querySelector<HTMLInputElement>(
                              '[data-tour="unleash-context-bar"] input',
                            );
                            if (trigger) {
                              trigger.focus();
                              trigger.click();
                            } else if (input) {
                              input.focus();
                              input.click();
                            } else if (onCreateProject) {
                              onCreateProject();
                            }
                          }}
                          data-testid="chat-btn-step1-cta-choose"
                        >
                          {t("chat.quickstart.step1CtaChoose")}
                        </Button>
                        {onCreateProject && !isK8sManagedWorkspace(runtime.remoteSession) ? (
                          <Button
                            className="control-button"
                            onPress={onCreateProject}
                            data-testid="chat-btn-step1-cta-create"
                          >
                            {t("chat.quickstart.step1CtaCreate")}
                          </Button>
                        ) : null}
                      </div>
                      {onCreateProjectInline &&
                      !projectId &&
                      !isK8sManagedWorkspace(runtime.remoteSession) ? (
                        <form
                          className="space-inline-form space-mt-2"
                          data-testid="chat-quickstart-inline-project-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const trimmed = j0ProjectName.trim();
                            if (!trimmed || j0ProjectBusy) return;
                            setJ0ProjectBusy(true);
                            void onCreateProjectInline(trimmed)
                              .then(() => {
                                setJ0ProjectName("");
                              })
                              .finally(() => {
                                setJ0ProjectBusy(false);
                              });
                          }}
                        >
                          <input
                            type="text"
                            className="control-input"
                            data-testid="chat-quickstart-inline-project-input"
                            value={j0ProjectName}
                            disabled={j0ProjectBusy}
                            placeholder={t("m321.j0.inlineCreatePlaceholder")}
                            aria-label={t("m321.j0.inlineCreatePlaceholder")}
                            onChange={(e) => {
                              setJ0ProjectName(e.currentTarget.value);
                            }}
                          />
                          <button
                            type="submit"
                            className="control-button control-button-primary"
                            data-testid="chat-quickstart-inline-project-submit"
                            disabled={j0ProjectBusy || j0ProjectName.trim().length === 0}
                          >
                            {t("m321.j0.inlineCreateSubmit")}
                          </button>
                        </form>
                      ) : null}
                    </li>
                    <li
                      className="chat-j0-quickstart-step"
                      data-done={draft.body.trim().length > 0}
                      data-testid="chat-quickstart-step-prompt"
                    >
                      <div>
                        <div className="chat-j0-quickstart-step-head">
                          <span className="chat-j0-quickstart-index" aria-hidden="true">
                            {draft.body.trim().length > 0 ? <Icon name="check" /> : "2"}
                          </span>
                          <strong>{t("chat.quickstart.step2Title")}</strong>
                        </div>
                        <p>
                          {draft.body.trim().length > 0
                            ? t("chat.quickstart.step2Done")
                            : t("chat.quickstart.step2Todo")}
                        </p>
                      </div>
                      <div className="chat-j0-quickstart-actions">
                        <Button
                          className="control-button control-button-primary"
                          onPress={() => {
                            textbox.current?.focus();
                          }}
                          data-testid="chat-btn-step2-cta"
                        >
                          {t("chat.quickstart.step2Cta")}
                        </Button>
                      </div>
                    </li>
                    <li
                      className="chat-j0-quickstart-step"
                      data-done={false}
                      data-testid="chat-quickstart-step-tools"
                    >
                      <div>
                        <div className="chat-j0-quickstart-step-head">
                          <span className="chat-j0-quickstart-index" aria-hidden="true">
                            3
                          </span>
                          <strong>{t("chat.quickstart.step3Title")}</strong>
                        </div>
                        <p>{t("chat.quickstart.step3Todo")}</p>
                      </div>
                      <div className="chat-j0-quickstart-actions">
                        {onOpenJourney ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              onOpenJourney("workflows");
                            }}
                            data-testid="chat-btn-step3-cta-workflows"
                          >
                            {t("chat.quickstart.step3CtaWorkflows")}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  </ol>
                ) : null}
              </section>
            ) : null}
          </div>
        ) : (
          <div className="chat-thread" data-tour="unleash-welcome-chat">
            <div className="chat-thread-header">
              <h1 id={titleId}>
                {conversation ? conversationLabel(conversation) : "Conversation"}
              </h1>
              <div className="space-actions">
                {canExportMarkdown && !readOnlySession ? (
                  <Button
                    className="control-button"
                    data-testid="chat-publish-dam-btn"
                    isPending={damPublishBusy}
                    isDisabled={damPublishBusy}
                    onPress={() => {
                      if (damPublishBusy) return;
                      const targetThreadId = threadId;
                      const reqGen = ++damPublishGenRef.current;
                      setDamPublishBusy(true);
                      setExportError(null);
                      const wsSlug = runtime.dataWorkspaceScope?.slug ?? projectId ?? "default";
                      const suiteCtx = resolveOvptSuiteContext({ currentApp: "unleash" });
                      const scribeBase = runtime.scribePublicUrl ?? suiteCtx.byId.scribe ?? null;
                      void (async () => {
                        try {
                          const built = await collectFullTranscriptMarkdown();
                          if (!built) return;
                          const result = await publishArtifactToDam({
                            dam_workspace_id: wsSlug,
                            title: built.title,
                            format: "md",
                            content_markdown: built.markdown,
                            open_in_scribe: true,
                          });
                          if (
                            damPublishGenRef.current !== reqGen ||
                            threadIdRef.current !== targetThreadId
                          ) {
                            return;
                          }
                          const scribeUrl = buildUnleashToScribeDeepLink(scribeBase, {
                            ...(result.asset_id ? { docId: result.asset_id } : {}),
                            action: "publish",
                            query: result.title,
                            workspace: result.dam_workspace_id,
                            lang: locale,
                          });
                          setDamPublishStatus({
                            threadId: targetThreadId,
                            text:
                              result.status === "published" && result.asset_id
                                ? t("m321.dam.publishedOk", { id: result.asset_id })
                                : t("m321.dam.publishedFallback"),
                            scribeUrl,
                          });
                        } catch (error) {
                          if (
                            damPublishGenRef.current !== reqGen ||
                            threadIdRef.current !== targetThreadId
                          ) {
                            return;
                          }
                          if (error instanceof SuiteBridgeConflictError) {
                            setDamPublishStatus({
                              threadId: targetThreadId,
                              text: t("m321.dam.conflictError"),
                              scribeUrl: null,
                            });
                          } else {
                            setExportError(
                              t("ui.spaces.ChatSpace.impossible_de_recuperer_tout_8870d7"),
                            );
                          }
                        } finally {
                          if (damPublishGenRef.current === reqGen) {
                            setDamPublishBusy(false);
                          }
                        }
                      })();
                    }}
                  >
                    {damPublishBusy ? t("m321.dam.publishing") : t("m321.dam.publishAndScribe")}
                  </Button>
                ) : null}
                {enabled ? (
                  <Button
                    className="chat-text-button"
                    onPress={refresh}
                    data-testid="chat-btn-actualiser"
                  >
                    {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}{" "}
                  </Button>
                ) : null}
              </div>
            </div>
            {isMissionThread && conversation?.missionId ? (
              <div
                className="space-receipt-card space-actions"
                role="region"
                data-testid="chat-mission-thread-banner"
              >
                <span>
                  {t("m321.chat.missionBanner", {
                    id: `#${conversation.missionId.slice(0, 8)}`,
                  })}
                </span>
                <div className="space-actions">
                  {!readOnlySession &&
                  conversation.state === "open" &&
                  !inlineMissionReplyUnlocked ? (
                    <Button
                      className="control-button control-button-primary"
                      data-testid="chat-mission-reply-inline"
                      onPress={() => {
                        setInlineMissionReplyUnlocked(true);
                        window.setTimeout(() => {
                          textbox.current?.focus();
                        }, 0);
                      }}
                    >
                      {t("m321.chat.missionReplyInline")}
                    </Button>
                  ) : null}
                  <Button
                    className="control-button"
                    data-testid="chat-open-mission-btn"
                    onPress={() => {
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({
                          destination: "conversations",
                          query: {
                            mission: conversation.missionId ?? "",
                            missionExchanges: "1",
                          },
                        });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                      onOpenJourney?.("conversations");
                    }}
                  >
                    {t("m321.chat.missionOpenSpace")}
                  </Button>
                </div>
              </div>
            ) : null}
            {enabled ? (
              <>
                <QueryStateView
                  reading={visibleReading}
                  emptyCheck={(value) => value.messages.length === 0 && value.turns.length === 0}
                  emptyLabel={t("ui.spaces.ChatSpace.ce_fil_est_vide_f3f5a1")}
                  loadingLabel={t("ui.spaces.ChatSpace.chargement_de_la_conversatio_aff798")}
                  errorLabel={t("ui.spaces.ChatSpace.impossible_de_charger_la_con_46fe45")}
                  onRetry={refresh}
                  testId="chat-query-item-l2139"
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
                            onDirectRetry={() => {
                              const original = messages.find(
                                (message) => message.id === turn.messageId,
                              );
                              if (!original) return;
                              if (
                                original.body.trim().length > 0 &&
                                !readOnlyThread &&
                                !sender.locked &&
                                selectedModel !== null
                              ) {
                                sender.submit({
                                  projectId,
                                  conversationId: threadId,
                                  revision: conversation?.revision ?? 0,
                                  body: original.body.trim(),
                                  attachments: original.attachments,
                                  assistantRequest: selectedModel,
                                });
                              } else {
                                prepareRetry(original);
                              }
                            }}
                          />
                        ))}
                      {messageCount > shownCount || hasOlderPages ? (
                        <div className="chat-inline">
                          <Button
                            className="control-button"
                            isDisabled={loadingOlderPages}
                            onPress={() => {
                              if (hasOlderPages && messageCount <= shownCount) {
                                void loadOlderPages().then((loaded) => {
                                  if (loaded) {
                                    revealingHistory.current = true;
                                    setShownCount((count) => count + CHAT_PAGE_SIZE);
                                  }
                                });
                              } else {
                                revealingHistory.current = true;
                                setShownCount((count) => count + CHAT_PAGE_SIZE);
                              }
                            }}
                            data-testid="chat-btn-chargement-des-messages-prec"
                          >
                            {loadingOlderPages
                              ? t("ui.spaces.ChatSpace.chargement_des_messages_prec_838d06")
                              : t("ui.spaces.ChatSpace.afficher_les_messages_preced_7a461a")}
                          </Button>
                        </div>
                      ) : null}
                      {olderPagesError ? (
                        <div
                          className="chat-feedback"
                          role="alert"
                          data-testid="chat-older-pages-error"
                        >
                          <p>{olderPagesError}</p>
                          <Button
                            className="chat-text-button"
                            isDisabled={loadingOlderPages}
                            onPress={() => {
                              void loadOlderPages().then((loaded) => {
                                if (loaded) {
                                  revealingHistory.current = true;
                                  setShownCount((count) => count + CHAT_PAGE_SIZE);
                                }
                              });
                            }}
                            data-testid="chat-btn-retry"
                          >
                            {t("errorBoundary.retry")}{" "}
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
                    errorLabel={t("ui.spaces.ChatSpace.impossible_d_actualiser_la_c_374571")}
                    onRetry={refresh}
                    testId="chat-query-item-l2271"
                  >
                    {() => null}
                  </QueryStateView>
                ) : null}
              </>
            ) : null}
          </div>
        )}
        <div
          className="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="chat-alert-item-l2285"
        >
          {liveAnnouncement}
        </div>
        {trackedUnknownForThread ? (
          <div className="chat-feedback" role="status" data-testid="chat-tracked-unknown-banner">
            <strong>
              {t("ui.spaces.ChatSpace.envoi_precedent_non_confirme_e4a6c0")}{" "}
              {trackedUnknownForThread.check === "expired"
                ? t("ui.spaces.ChatSpace.recu_expire_fa766d")
                : t("ui.spaces.ChatSpace.lignee_historique_98bfa6")}
              ).
            </strong>
            <p className="chat-muted">
              {t("ui.spaces.ChatSpace.reference_conservee_5a0814")}{" "}
              <code>{trackedUnknownForThread.commandId}</code>
              {t("ui.spaces.ChatSpace.verifiez_l_historique_du_fil_616c16")}{" "}
            </p>
            <Button
              className="chat-text-button"
              onPress={() => {
                if (threadId === null) return;
                setTrackedUnknowns((prev) => {
                  const next = new Map(prev);
                  next.delete(threadId);
                  return next;
                });
              }}
              data-testid="chat-btn-masquer-ce-rappel"
            >
              {t("ui.spaces.ChatSpace.masquer_ce_rappel_c17f6d")}{" "}
            </Button>
          </div>
        ) : null}
        {threadId === null && isolatedNewQuestionUnknowns.length > 0 ? (
          <div
            className="chat-feedback"
            role="status"
            data-testid="chat-isolated-new-unknowns-banner"
          >
            <strong>
              {isolatedNewQuestionUnknowns.length === 1
                ? t("ui.spaces.ChatSpace.1_nouvelle_question_preceden_5e6416")
                : t("ui.spaces.ChatSpace.p0_nouvelles_questions_prece_8aabd0", {
                    p0: String(isolatedNewQuestionUnknowns.length),
                  })}
            </strong>
            <ul className="chat-isolated-unknown-list">
              {isolatedNewQuestionUnknowns.map((record) => (
                <li key={record.commandId}>
                  <span>
                    {t("ui.spaces.ChatSpace.demande_8a42d9")} <code>{record.commandId}</code> (fil{" "}
                    <code>{record.conversationId}</code>,{" "}
                    {record.check === "expired"
                      ? t("ui.spaces.ChatSpace.recu_expire_fa766d")
                      : t("ui.spaces.ChatSpace.lignee_historique_98bfa6")}
                    )
                    {record.isolatedDraftBody
                      ? t("ui.spaces.ChatSpace.p0_eaed93", { p0: record.isolatedDraftBody })
                      : ""}
                  </span>
                  <Button
                    className="chat-text-button"
                    onPress={() => {
                      setIsolatedNewQuestionUnknowns((prev) =>
                        prev.filter((item) => item.commandId !== record.commandId),
                      );
                      setTrackedUnknowns((prev) => {
                        const next = new Map(prev);
                        next.delete(record.conversationId);
                        return next;
                      });
                    }}
                    data-testid="chat-btn-hide"
                  >
                    {t("auth.hide")}{" "}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {pendingSuggestionBody !== null ? (
          <div className="chat-feedback" role="status" data-testid="chat-suggestion-confirm">
            <span>{t("ui.spaces.ChatSpace.votre_brouillon_contient_dej_c59b29")}</span>
            <div className="chat-inline">
              <Button
                className="control-button"
                onPress={() => {
                  setPreviousDraftByKey((prev) => {
                    const next = new Map(prev);
                    next.set(currentDraftKey, draft);
                    return next;
                  });
                  setDraft((previous) => ({ ...previous, body: pendingSuggestionBody }));
                  setPendingSuggestionByKey((prev) => {
                    const next = new Map(prev);
                    next.delete(currentDraftKey);
                    return next;
                  });
                  textbox.current?.focus();
                }}
                data-testid="chat-btn-remplacer-le-texte"
              >
                {t("ui.spaces.ChatSpace.remplacer_le_texte_1dee91")}{" "}
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setPreviousDraftByKey((prev) => {
                    const next = new Map(prev);
                    next.set(currentDraftKey, draft);
                    return next;
                  });
                  setDraft((previous) => ({
                    ...previous,
                    body: `${previous.body.trimEnd()}\n${pendingSuggestionBody}`,
                  }));
                  setPendingSuggestionByKey((prev) => {
                    const next = new Map(prev);
                    next.delete(currentDraftKey);
                    return next;
                  });
                  textbox.current?.focus();
                }}
                data-testid="chat-btn-ajouter-a-la-suite"
              >
                {t("ui.spaces.ChatSpace.ajouter_a_la_suite_be1f96")}{" "}
              </Button>
              <Button
                className="chat-text-button"
                onPress={() => {
                  setPendingSuggestionByKey((prev) => {
                    const next = new Map(prev);
                    next.delete(currentDraftKey);
                    return next;
                  });
                  textbox.current?.focus();
                }}
                data-testid="chat-btn-annuler"
              >
                {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
              </Button>
            </div>
          </div>
        ) : null}
        {previousDraftSnapshot !== null ? (
          <div className="chat-inline" role="status" data-testid="chat-alert-item-l2426">
            <span className="chat-muted">
              {t("ui.spaces.ChatSpace.brouillon_precedent_mis_de_c_b34938")}
            </span>
            <Button
              className="chat-text-button"
              onPress={() => {
                setDraft(() => previousDraftSnapshot);
                setPreviousDraftByKey((prev) => {
                  const next = new Map(prev);
                  next.delete(currentDraftKey);
                  return next;
                });
                textbox.current?.focus();
              }}
              data-testid="chat-btn-restaurer-le-brouillon-prece"
            >
              {t("ui.spaces.ChatSpace.restaurer_le_brouillon_prece_6a879b")}{" "}
            </Button>
          </div>
        ) : null}
        <div className="chat-compose" hidden={readOnlyThread} data-tour="unleash-chat-composer">
          {skillIssue ? (
            <div className="chat-feedback" role="alert" data-testid="chat-skill-issue-banner">
              <strong>
                {skillIssue.kind === "not_found"
                  ? t("ui.spaces.ChatSpace.competence_introuvable_p0_2b3ee7", {
                      p0: skillIssue.skillId,
                    })
                  : t("ui.spaces.ChatSpace.impossible_de_charger_la_com_ab3857", {
                      p0: skillIssue.skillId,
                    })}
              </strong>
              <p className="chat-muted">
                {skillIssue.kind === "not_found"
                  ? t("ui.spaces.ChatSpace.cette_reference_n_apparait_p_132d0e")
                  : skillIssue.message}
              </p>
              <div className="chat-inline">
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setSkillRetryNonce((n) => n + 1);
                  }}
                  data-testid="chat-btn-retry-2"
                >
                  {t("errorBoundary.retry")}{" "}
                </Button>
                <Button
                  className="chat-text-button"
                  onPress={() => {
                    setSkillIssueByKey((prev) => {
                      const next = new Map(prev);
                      next.delete(currentDraftKey);
                      return next;
                    });
                    clearUrlSkillParam();
                  }}
                  data-testid="chat-btn-retirer"
                >
                  {t("ui.components.workflows.AutomationDataTools.retirer_54ec24")}{" "}
                </Button>
              </div>
            </div>
          ) : null}
          {activeSkill ? (
            <div
              className="ui-wizard-info-box space-mb-2"
              role="status"
              data-testid="chat-active-skill-banner"
            >
              <Sparkles size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>
                <strong>
                  {t("ui.spaces.ChatSpace.competence_active_aad8f7")} {activeSkill.name}
                </strong>
                {activeSkill.description ? ` — ${activeSkill.description}` : ""}
              </span>
              <Button
                className="chat-text-button"
                aria-label={t("ui.spaces.ChatSpace.retirer_la_competence_p0_e9eecd", {
                  p0: activeSkill.name,
                })}
                isDisabled={sender.locked}
                onPress={() => {
                  removeSkillFromCurrentDraft(activeSkill.id);
                }}
                data-testid="chat-btn-retirer-2"
              >
                {t("ui.components.workflows.AutomationDataTools.retirer_54ec24")}{" "}
              </Button>
            </div>
          ) : null}
          <form
            className="chat-compose-form"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
            data-testid="chat-form-references-jointes"
          >
            <label htmlFor={titleId + "-question"} className="sr-only">
              {t("ui.spaces.ChatSpace.votre_question_4a7d3c")}{" "}
            </label>
            <textarea
              id={titleId + "-question"}
              data-testid={active ? "chat-composer-input" : "chat-composer-input-inactive"}
              aria-describedby={noticeId}
              ref={textbox}
              placeholder={
                activeSkill
                  ? t("ui.spaces.ChatSpace.posez_votre_question_avec_la_adac0e", {
                      p0: activeSkill.name,
                    })
                  : t("ui.spaces.ChatSpace.ecrivez_votre_question_e9cb95")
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
              <ul
                className="chat-reference-chips"
                aria-label={t("ui.spaces.ChatSpace.references_jointes_953937")}
              >
                {draft.references.map((reference, index) => (
                  <li key={`${referenceKey(reference.attachment)}-${String(index)}`}>
                    <span title={reference.description}>{reference.label}</span>
                    <Button
                      className="chat-text-button"
                      aria-label={t("ui.spaces.ChatSpace.retirer_p0_63fa25", {
                        p0: reference.label,
                      })}
                      isDisabled={sender.locked}
                      onPress={() => {
                        if (reference.attachment.kind === "skill_version") {
                          removeSkillFromCurrentDraft(reference.attachment.id);
                          return;
                        }
                        setDraft((previous) => ({
                          ...previous,
                          references: previous.references.filter(
                            (_, position) => position !== index,
                          ),
                        }));
                      }}
                      // ovpt-front-guard-allow: testid-rename M338-UNL-E-DIALOGUE-013 requires unique per-reference data-testid instead of duplicate chat-btn-retirer-p0
                      data-testid={referenceRemoveTestId(reference.attachment, index)}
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
                    onStatusChange={setEnterprisePickerStatus}
                    {...(openModelOptionsSignal?.threadKey === (threadId ?? "new")
                      ? { openOptionsRequest: openModelOptionsSignal.id }
                      : {})}
                    newConversation={threadId === null}
                    {...(effectiveModelOpenRequest !== undefined
                      ? { openRequest: effectiveModelOpenRequest }
                      : {})}
                    {...(pinnedProfile ? { conversationProfile: pinnedProfile } : {})}
                  />
                </div>
              ) : null}
              <div className="chat-compose-submit-group">
                <Button
                  className="chat-text-button"
                  aria-label={t("ui.spaces.ChatSpace.ajouter_une_reference_ccaa72")}
                  isDisabled={!enabled || sender.locked}
                  onPress={() => {
                    atTriggerCaretRef.current = null;
                    setReferencesOpen(true);
                  }}
                  data-testid="chat-btn-reference"
                >
                  {t("ui.components.charts.ModelCostComparisonChart.reference_f8130b")}{" "}
                  <span aria-hidden="true">@</span>
                </Button>
                <Button
                  type="submit"
                  className="control-button control-button-primary"
                  data-testid={active ? "chat-composer-send" : "chat-composer-send-inactive"}
                  isDisabled={!canSend}
                >
                  {t("ui.spaces.ChatSpace.envoyer_e9ce24")} <Icon name="arrow-up" />
                </Button>
              </div>
            </div>
          </form>
        </div>
        <p id={noticeId} className="chat-muted chat-notice">
          {noticeText !== null ? (
            noticeText
          ) : (
            <span className="chat-shortcuts-group">
              <span className="chat-shortcut-item">
                {t("ui.spaces.ChatSpace.entree_pour_envoyer_f850b2")}
              </span>
              <span className="chat-shortcut-sep" aria-hidden="true">
                ·
              </span>
              <span className="chat-shortcut-item">
                {t("ui.spaces.ChatSpace.maj_entree_pour_une_nouvelle_3ba797")}
              </span>
            </span>
          )}
          {modelValidationError !== null ? (
            <>
              {" "}
              <Button
                className="chat-text-button"
                onPress={() => {
                  setOpenModelOptionsSignal((prev) => ({
                    id: (prev?.id ?? 0) + 1,
                    threadKey: threadId ?? "new",
                  }));
                }}
                data-testid="chat-btn-corriger-la-limite"
              >
                {t("ui.spaces.ChatSpace.corriger_la_limite_bc4493")}{" "}
              </Button>
            </>
          ) : null}
          {showEnterpriseActionButton ? (
            <>
              {" "}
              <Button
                className="chat-text-button"
                onPress={() => {
                  setLocalModelOpenRequest((n) => n + 1);
                }}
                data-testid="chat-btn-ouvrir-les-modeles"
              >
                {t("ui.spaces.ChatSpace.ouvrir_les_modeles_4085d7")}{" "}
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
              const isolatedBody =
                sender.state.draftBinding?.body ??
                (draft.body.trim().length > 0 ? draft.body.trim() : undefined);
              setExportError(null);
              setOpenModelOptionsSignal(null);
              setShownCount(CHAT_PAGE_SIZE);
              openedTail.current = null;
              followedMessage.current = null;
              onIsolateUnknownSend({
                commandId: sender.state.command.command_id,
                conversationId: sender.state.command.aggregate_id,
                check: sender.state.check,
                details: sender.state.details,
                ...(isolatedBody !== undefined ? { isolatedDraftBody: isolatedBody } : {}),
              });
            }
          }}
        />
      </div>
      <InlineConfirmDialog
        open={pendingRetryMessage !== null}
        title={t("ui.spaces.ChatSpace.remplacer_votre_brouillon_en_44c55e")}
        description={t("ui.spaces.ChatSpace.votre_compositeur_contient_d_22163c")}
        confirmLabel={t("ui.spaces.ChatSpace.reprendre_cette_question_239972")}
        testId="chat-retry-replace-confirm"
        onConfirm={() => {
          const target = pendingRetryMessage;
          setPendingRetryByKey((prev) => {
            if (!prev.has(currentDraftKey)) return prev;
            const next = new Map(prev);
            next.delete(currentDraftKey);
            return next;
          });
          if (target) {
            applyRetryDraft(target);
            window.setTimeout(() => {
              textbox.current?.focus();
            }, 0);
          }
        }}
        onCancel={() => {
          setPendingRetryByKey((prev) => {
            if (!prev.has(currentDraftKey)) return prev;
            const next = new Map(prev);
            next.delete(currentDraftKey);
            return next;
          });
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
          onSelectMany={(references) => {
            atTriggerCaretRef.current = null;
            for (const reference of references) {
              attach(reference);
            }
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
