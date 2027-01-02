// SPDX-License-Identifier: Apache-2.0

import { Button } from "react-aria-components";
import type { ChatSender } from "./useChatSend";
import { t, useI18n, createLocalizedMap } from "../../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../../components/ui/UiDisclosure";

const CHECK_MESSAGES: ReadonlyMap<
  "unconfirmed" | "historical" | "expired" | "unavailable",
  string
> = createLocalizedMap([
  ["unconfirmed", "ui.spaces.chat.ChatSendStatus.le_service_de_conversation_n_c4f796"],
  ["historical", "ui.spaces.chat.ChatSendStatus.le_recu_appartient_a_une_lig_e989df"],
  ["expired", "ui.spaces.chat.ChatSendStatus.le_recu_complet_a_expire_le__256b8a"],
  ["unavailable", "ui.spaces.chat.ChatSendStatus.le_recu_est_indisponible_pou_6dabf2"],
]);

const CONFIRMED_BLOCK_REASONS: ReadonlyMap<string, string> = createLocalizedMap([
  ["budget_exhausted", "ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_car_l_0ac95f"],
  ["model_calls_forbidden", "ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_par_l_ec00dc"],
  ["security_policy", "ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_par_l_240e8c"],
  ["policy_denied", "ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_par_u_083977"],
]);

function blockedHumanReason(reason: string | null | undefined): string {
  const normalized = typeof reason === "string" ? reason.trim() : "";
  if (normalized.length === 0) {
    return t("ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_pour__8a12f4");
  }
  const known = CONFIRMED_BLOCK_REASONS.get(normalized.toLowerCase());
  if (known !== undefined) {
    return known;
  }
  return t("ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_bloque_par_l_08b2c2", { p0: normalized });
}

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
  useI18n();
  const { state, checking } = sender;
  if (state.kind === "idle") return null;
  if (state.kind === "pending")
    return (
      <p role="status" className="chat-muted" data-testid="chat-send-status-alert-envoi-en-cours">
        {t("ui.spaces.chat.ChatSendStatus.envoi_en_cours_2de800")}{" "}
      </p>
    );
  if (state.kind === "committed") {
    if (!showCommitted) return null;
    return (
      <p
        role="status"
        className="chat-send-success"
        data-testid="chat-send-status-alert-message-enregistre"
      >
        {t("ui.spaces.chat.ChatSendStatus.message_enregistre_afab7c")}{" "}
      </p>
    );
  }
  if (state.kind === "refused") {
    const isReceiptStateRefusal = state.code === "blocked" || state.code === "rejected";
    const humanReason = isReceiptStateRefusal
      ? state.code === "blocked"
        ? blockedHumanReason(state.reason)
        : t("ui.spaces.chat.ChatSendStatus.cet_envoi_a_ete_rejete_par_l_5b0626")
      : state.details;
    return (
      <div className="chat-feedback" role="alert" data-testid="chat-send-status-alert-item-l72">
        <strong>{t("ui.spaces.chat.ChatSendStatus.le_message_a_ete_refuse_ead16b")}</strong>
        <p>{humanReason}</p>
        <UiDisclosure className="chat-technical">
          <UiDisclosureSummary data-testid="chat-send-status-disclosure-technical-details">
            {t("topbar.technicalDetails")}
          </UiDisclosureSummary>
          <p>{state.code}</p>
          {state.reason ? <p>{state.reason}</p> : null}
          {isReceiptStateRefusal ? <code>{state.details}</code> : null}
        </UiDisclosure>
      </div>
    );
  }
  if (state.kind === "retryable") {
    return (
      <div className="chat-feedback" role="alert" data-testid="chat-send-status-alert-item-l86">
        <strong>{t("ui.spaces.chat.ChatSendStatus.service_temporairement_indis_7146d3")}</strong>
        <Button
          className="control-button"
          isDisabled={!active}
          onPress={() => {
            sender.retry();
          }}
          data-testid="chat-send-status-btn-reessayer-cet-envoi"
        >
          {t("ui.spaces.chat.ChatSendStatus.reessayer_cet_envoi_a7bf7f")}{" "}
        </Button>
        <UiDisclosure className="chat-technical">
          <UiDisclosureSummary data-testid="chat-send-status-disclosure-technical-details-2">
            {t("topbar.technicalDetails")}
          </UiDisclosureSummary>
          <p>{state.details}</p>
        </UiDisclosure>
      </div>
    );
  }
  const isTerminalCheck = state.check === "expired" || state.check === "historical";
  const checkMessage = state.check ? CHECK_MESSAGES.get(state.check) : undefined;
  return (
    <div
      className="chat-feedback"
      role="alert"
      data-testid="chat-send-status-alert-cet-ancien-recu-provient-d-u"
    >
      <strong>{t("ui.spaces.chat.ChatSendStatus.envoi_a_verifier_4dd494")}</strong>
      <div className="chat-inline">
        <Button
          className="control-button"
          isDisabled={checking || !active}
          onPress={() => void sender.verify()}
          data-testid="chat-send-status-btn-verifying"
        >
          {checking
            ? t("auth.verifying")
            : t("ui.spaces.chat.ChatSendStatus.verifier_l_envoi_e0987a")}
        </Button>
        {isTerminalCheck && onIsolateUnknown ? (
          <Button
            className="control-button"
            onPress={onIsolateUnknown}
            data-testid="chat-send-status-btn-conserver-le-suivi-et-ouvrir"
          >
            {t("ui.spaces.chat.ChatSendStatus.conserver_le_suivi_et_ouvrir_94a14f")}{" "}
          </Button>
        ) : null}
      </div>
      {checkMessage ? <p>{checkMessage}</p> : null}
      {state.check === "historical" ? (
        <p className="chat-muted">
          {t("ui.spaces.chat.ChatSendStatus.cet_ancien_recu_provient_d_u_49eb49")}{" "}
        </p>
      ) : null}
      {isTerminalCheck ? (
        <p className="chat-muted">
          {t("ui.spaces.chat.ChatSendStatus.la_confirmation_automatique__c13b9d")}{" "}
        </p>
      ) : null}
      <UiDisclosure className="chat-technical">
        <UiDisclosureSummary data-testid="chat-send-status-disclosure-technical-details-3">
          {t("topbar.technicalDetails")}
        </UiDisclosureSummary>
        <p>{state.details}</p>
        <code>{state.command.command_id}</code>
      </UiDisclosure>
    </div>
  );
}
