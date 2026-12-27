// SPDX-License-Identifier: Apache-2.0

import { Button } from "react-aria-components";
import type { ChatSender } from "./useChatSend";

const CHECK_MESSAGES = {
  unconfirmed: "Le service local ne confirme pas encore cet envoi. Le brouillon est conservé.",
  historical: "Le reçu appartient à une lignée précédente. Le brouillon est conservé.",
  expired: "Le reçu complet a expiré. Le brouillon est conservé.",
  unavailable: "Le reçu est indisponible pour le moment. Le brouillon est conservé.",
};

export function ChatSendStatus({
  sender,
  active,
  showCommitted = true,
  onIsolateUnknown,
}: {
  sender: ChatSender;
  active: boolean;
  showCommitted?: boolean;
  onIsolateUnknown?: () => void;
}) {
  const { state, checking } = sender;
  if (state.kind === "idle") return null;
  if (state.kind === "pending")
    return (
      <p role="status" className="chat-muted">
        Envoi en cours…
      </p>
    );
  if (state.kind === "committed") {
    if (!showCommitted) return null;
    return (
      <p role="status" className="chat-send-success">
        Message enregistré.
      </p>
    );
  }
  if (state.kind === "refused") {
    const isReceiptStateRefusal = state.code === "blocked" || state.code === "rejected";
    const humanReason = isReceiptStateRefusal
      ? state.code === "blocked"
        ? "Cet envoi a été bloqué par la politique de sécurité ou de budget active. Vérifiez le modèle sélectionné ou les paramètres avant de réessayer."
        : "Cet envoi a été rejeté par le service. Vérifiez l’état de la conversation et votre saisie avant de réessayer."
      : state.details;
    return (
      <div className="chat-feedback" role="alert">
        <strong>Le message a été refusé.</strong>
        <p>{humanReason}</p>
        <details className="chat-technical">
          <summary>Détails techniques</summary>
          <p>{state.code}</p>
          {isReceiptStateRefusal ? <code>{state.details}</code> : null}
        </details>
      </div>
    );
  }
  if (state.kind === "retryable") {
    return (
      <div className="chat-feedback" role="alert">
        <strong>Service temporairement indisponible.</strong>
        <Button
          className="control-button"
          isDisabled={!active}
          onPress={() => {
            sender.retry();
          }}
        >
          Réessayer cet envoi
        </Button>
        <details className="chat-technical">
          <summary>Détails techniques</summary>
          <p>{state.details}</p>
        </details>
      </div>
    );
  }
  const isTerminalCheck = state.check === "expired" || state.check === "historical";
  return (
    <div className="chat-feedback" role="alert">
      <strong>Envoi à vérifier.</strong>
      <div className="chat-inline">
        <Button
          className="control-button"
          isDisabled={checking || !active}
          onPress={() => void sender.verify()}
        >
          {checking ? "Vérification en cours…" : "Vérifier l’envoi"}
        </Button>
        {isTerminalCheck && onIsolateUnknown ? (
          <Button className="control-button" onPress={onIsolateUnknown}>
            Conserver le suivi et ouvrir un autre fil
          </Button>
        ) : null}
      </div>
      {state.check ? <p>{CHECK_MESSAGES[state.check]}</p> : null}
      {isTerminalCheck ? (
        <p className="chat-muted">
          La confirmation automatique n’est plus possible pour ce reçu. Aucun renvoi automatique ne
          sera effectué : consultez le fil ou ouvrez une autre conversation.
        </p>
      ) : null}
      <details className="chat-technical">
        <summary>Détails techniques</summary>
        <p>{state.details}</p>
        <code>{state.command.command_id}</code>
      </details>
    </div>
  );
}
