// SPDX-License-Identifier: Apache-2.0

import type { Ref } from "react";
import { Button } from "react-aria-components";
import type { TransportAdapter } from "../../ipc/types";
import { CHAT_DATE, referenceKey, type AssistantTurn, type ChatMessage } from "./chatViews";
import { ChatMarkdown, CopyText } from "./ChatMarkdown";
import { ChatProvenance } from "./ChatTurnStatus";

function attachmentLabel(kind: string) {
  switch (kind) {
    case "provider_profile":
      return "Profil de modèle";
    case "project":
      return "Projet";
    case "workflow_version":
      return "Workflow";
    case "skill_version":
      return "Compétence";
    default:
      return "Référence";
  }
}

export function formatParticipantDetail(author: string): string | null {
  const trimmed = author.trim();
  if (trimmed.length === 0 || trimmed === "operator") {
    return null;
  }
  if (trimmed.startsWith("uid:")) {
    const uid = trimmed.slice(4).trim();
    return uid.length > 0 ? `Compte #${uid}` : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const id = trimmed.slice(colonIdx + 1).trim();
    if (prefix === "agent") {
      return `Agent ${id}`;
    }
    return `${id} (${prefix})`;
  }
  return trimmed;
}

export function ChatMessageView({
  item,
  mine,
  operatorUid = null,
  messageRef,
  transport,
  onTransform,
  turn,
}: {
  item: ChatMessage;
  mine: boolean;
  operatorUid?: number | null;
  messageRef?: Ref<HTMLElement>;
  transport: TransportAdapter;
  onTransform?: () => void;
  turn?: AssistantTurn;
}) {
  const assistant = item.author === "assistant";
  const human = operatorUid !== null && item.author === `uid:${String(operatorUid)}`;
  const participantDetail =
    !assistant && !mine && !human ? formatParticipantDetail(item.author) : null;
  return (
    <article
      className="chat-message"
      data-mine={mine || human}
      data-assistant={assistant}
      data-message-id={item.id}
      ref={messageRef}
    >
      <div className="chat-message-meta">
        <strong>{assistant ? "Assistant" : mine || human ? "Vous" : "Participant"}</strong>
        {participantDetail ? (
          <span className="chat-message-author-detail" title={item.author}>
            {participantDetail}
          </span>
        ) : null}
        <time dateTime={new Date(item.createdAt).toISOString()}>
          {CHAT_DATE.format(item.createdAt)}
        </time>
        {item.needsProcessing ? <span>En attente de traitement</span> : null}
      </div>
      {assistant ? (
        <ChatMarkdown body={item.body} transport={transport} />
      ) : (
        <p className="chat-message-body">{item.body}</p>
      )}
      {assistant && turn ? <ChatProvenance turn={turn} /> : null}
      {assistant ? (
        <div className="chat-message-actions">
          <CopyText text={item.body} label="Copier la réponse" />
          {onTransform ? (
            <Button className="chat-text-button" onPress={onTransform}>
              Transformer en workflow
            </Button>
          ) : null}
        </div>
      ) : null}
      {item.attachments.length > 0 ? (
        <ul className="chat-attachment-list" aria-label="Pièces jointes du message">
          {item.attachments.map((attachment, index) => (
            <li key={referenceKey(attachment) + "-" + String(index)}>
              <span>{attachmentLabel(attachment.kind)}</span>
              <code>{attachment.id}</code>
              {attachment.version ? <span>version {attachment.version}</span> : null}
              {attachment.digest ? (
                <code title={attachment.digest}>{attachment.digest.slice(0, 14)}</code>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}
