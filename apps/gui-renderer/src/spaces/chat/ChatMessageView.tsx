// SPDX-License-Identifier: Apache-2.0

import type { Ref } from "react";
import { Button } from "react-aria-components";
import type { TransportAdapter } from "../../ipc/types";
import { CHAT_DATE, referenceKey, type AssistantTurn, type ChatMessage } from "./chatViews";
import { ChatMarkdown, CopyText } from "./ChatMarkdown";
import { ChatProvenance } from "./ChatTurnStatus";
import { t, useI18n } from "../../i18n";

function attachmentLabel(kind: string) {
  switch (kind) {
    case "provider_profile":
      return t("ui.spaces.ChatSpace.profil_de_modele_2bdf8a");
    case "project":
      return t("ui.components.WorkflowRunPanel.projet_a9de3a");
    case "workflow_version":
      return t("ui.spaces.ChatSpace.workflow_d7a484");
    case "skill_version":
      return t("ui.spaces.ChatSpace.competence_af548e");
    default:
      return t("ui.components.charts.ModelCostComparisonChart.reference_f8130b");
  }
}

export function formatParticipantDetail(author: string): string | null {
  const trimmed = author.trim();
  if (trimmed.length === 0 || trimmed === "operator") {
    return null;
  }
  if (trimmed.startsWith("uid:")) {
    const uid = trimmed.slice(4).trim();
    return uid.length > 0
      ? t("ui.spaces.chat.ChatMessageView.compte_p0_99d41c", { p0: uid })
      : trimmed;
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
  useI18n();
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
        <strong>
          {assistant
            ? t("ui.spaces.chat.ChatMessageView.auteur_assistant")
            : mine || human
              ? t("ui.spaces.chat.ChatMessageView.auteur_vous")
              : t("ui.spaces.chat.ChatMessageView.auteur_participant")}
        </strong>
        {participantDetail ? (
          <span className="chat-message-author-detail" title={item.author}>
            {participantDetail}
          </span>
        ) : null}
        <time dateTime={new Date(item.createdAt).toISOString()}>
          {CHAT_DATE.format(item.createdAt)}
        </time>
        {item.needsProcessing ? (
          <span>{t("ui.spaces.chat.ChatMessageView.en_attente_de_traitement_e570e1")}</span>
        ) : null}
      </div>
      {assistant ? (
        <ChatMarkdown body={item.body} transport={transport} />
      ) : (
        <p className="chat-message-body">{item.body}</p>
      )}
      {assistant && turn ? <ChatProvenance turn={turn} /> : null}
      {assistant ? (
        <div className="chat-message-actions">
          <CopyText
            text={item.body}
            label={t("ui.spaces.chat.ChatMessageView.copier_la_reponse_6af78c")}
          />
          {onTransform ? (
            <Button
              className="chat-text-button"
              onPress={onTransform}
              data-testid="chat-message-view-btn-transformer-en-workflow"
            >
              {t("ui.spaces.chat.ChatMessageView.transformer_en_workflow_5b2dd5")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      {item.attachments.length > 0 ? (
        <ul
          className="chat-attachment-list"
          aria-label={t("ui.spaces.chat.ChatMessageView.pieces_jointes_du_message_797845")}
        >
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
