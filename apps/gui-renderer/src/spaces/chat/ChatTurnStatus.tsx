// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Button } from "react-aria-components";
import type { ReasonCode } from "../../generated/ReasonCode";
import { t, useI18n, createLocalizedMap } from "../../i18n";
import { formatLocalizedNumber } from "../../i18n/formatters";
import { number, record } from "../../ipc/projections";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { TransportAdapter } from "../../ipc/types";
import { CommandFeedbackBox, isRemoteRuntimeSession, useSpaceCommand } from "../shared";
import {
  AiGuardBlockCta,
  extractDomainFromErrorText,
  inferAiGuardBlockKind,
} from "../../components/suite/AiGuardBlockCta";
import type { AssistantTurn } from "./chatViews";

const TURN_LABELS = createLocalizedMap([
  ["queued", "ui.spaces.chat.ChatTurnStatus.en_attente_d_une_place_de_ge_fdb837"],
  ["running", "ui.spaces.chat.ChatTurnStatus.l_assistant_prepare_sa_repon_96be91"],
  ["failed", "ui.spaces.chat.ChatTurnStatus.la_reponse_n_a_pas_pu_etre_p_3282ea"],
  ["cancelled", "ui.spaces.chat.ChatTurnStatus.generation_arretee_dfc71f"],
  ["outcome_unknown", "ui.spaces.chat.ChatTurnStatus.resultat_de_generation_incon_387bdb"],
]);

const PROTOCOL_TURN_REASONS: Partial<Record<ReasonCode, string>> = {
  get BUDGET_EXHAUSTED() {
    return t("ui.spaces.chat.ChatTurnStatus.le_budget_configure_pour_ce__4eab06");
  },
  get MODEL_CALLS_FORBIDDEN() {
    return t("ui.spaces.chat.ChatTurnStatus.la_politique_interdit_les_ap_9797dc");
  },
  get PRICING_UNKNOWN() {
    return t("ui.spaces.chat.ChatTurnStatus.ce_modele_n_a_pas_de_tarif_c_a9ee4f");
  },
};

const TURN_REASONS = new Map<string, string>([
  ...Object.entries(PROTOCOL_TURN_REASONS),
  [
    "inference_locality_unknown",
    "Le serveur n’a pas pu être attesté comme local. La génération a été bloquée.",
  ],
  [
    "conversation_cancelled_in_flight",
    "L’arrêt a été demandé après le départ de l’appel. Son résultat reste inconnu.",
  ],
  [
    "conversation_cancelled_before_dispatch",
    "La génération a été arrêtée avant l’envoi au modèle.",
  ],
  ["conversation_output_truncated", "La réponse a atteint la limite de jetons."],
]);

export function ChatProvenance({ turn }: { turn: AssistantTurn }) {
  useI18n();
  const runtime = useRuntimeContext();
  const isRemote = isRemoteRuntimeSession(runtime);
  const localityBadge =
    turn.observedLocality === "local" || turn.observedLocality === "local_only"
      ? t("ui.spaces.chat.ChatTurnStatus.local_observe_e7435c")
      : !isRemote && turn.observedLocality === "approved_remote"
        ? t("ui.spaces.chat.ChatTurnStatus.distant_approuve_f0dbb2")
        : !isRemote && turn.observedLocality === "remote"
          ? t("ui.spaces.chat.ChatTurnStatus.distant_observe_be9512")
          : null;

  return (
    <div
      className="chat-provenance"
      aria-label={t("ui.spaces.chat.ChatTurnStatus.provenance_de_la_reponse_dc127d")}
    >
      <span>{turn.model}</span>
      {localityBadge ? <span>{localityBadge}</span> : null}
      {turn.latencyMs === null ? null : (
        <span>
          {turn.latencyMs > 0 && turn.latencyMs < 1000
            ? `${formatLocalizedNumber(turn.latencyMs)} ms`
            : `${formatLocalizedNumber(turn.latencyMs / 1000, { maximumFractionDigits: 1 })} s`}
        </span>
      )}
      {turn.outputTokens === null ? null : (
        <span>
          {turn.outputTokens > 1
            ? t("units.tokenPlural", { value: formatLocalizedNumber(turn.outputTokens) })
            : t("units.tokenSingular", { value: formatLocalizedNumber(turn.outputTokens) })}{" "}
          {t("ui.spaces.chat.ChatTurnStatus.en_sortie_4b39dc")}{" "}
        </span>
      )}
    </div>
  );
}

export function ChatTurnStatus({
  turn,
  transport,
  projectId,
  onRefresh,
  onRetry,
  onDirectRetry,
  canStop,
  canRetry = true,
  retryDisabledReason,
}: {
  turn: AssistantTurn;
  transport: TransportAdapter;
  projectId: string | null;
  onRefresh: () => void;
  onRetry: () => void;
  onDirectRetry?: () => void;
  canStop?: boolean;
  canRetry?: boolean;
  retryDisabledReason?: string | undefined;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const isRemote = isRemoteRuntimeSession(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const allowStop = (canStop ?? true) && !readOnlySession;
  const allowRetry = canRetry && !readOnlySession;
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);
  const command = useSpaceCommand(transport, onRefresh);
  const active = turn.state === "queued" || turn.state === "running";
  const locked =
    !allowStop ||
    reading ||
    requested ||
    command.state.kind === "submitting" ||
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";

  async function stop() {
    if (locked) return;
    setReading(true);
    setError(null);
    try {
      const { result } = await transport.executeQuery("GetInvocation", {
        project_id: projectId,
        payload: { invocation_id: turn.invocationId },
      });
      const projection = record(result);
      const revision = number(projection.revision);
      const accepted = await command.submit("RequestInterruption", {
        projectId,
        aggregateId: turn.invocationId,
        expectedRevision: revision,
        payload: {
          target_kind: "invocation",
          target_id: turn.invocationId,
          reason: t("ui.spaces.chat.ChatTurnStatus.arret_demande_depuis_la_conv_51e5a8"),
        },
      });
      if (accepted) setRequested(true);
    } catch {
      setError(t("ui.spaces.chat.ChatTurnStatus.impossible_de_relire_la_gene_34e605"));
    } finally {
      setReading(false);
    }
  }

  if (turn.state === "succeeded") return null;
  return (
    <section
      className="chat-turn-status"
      data-state={turn.state}
      aria-label={t("ui.spaces.chat.ChatTurnStatus.etat_de_la_reponse_ia_dee1f0")}
    >
      <div
        className="chat-turn-caption"
        role="status"
        data-testid="chat-turn-status-alert-item-l172"
      >
        {active ? <span className="chat-generation-indicator" aria-hidden="true" /> : null}
        <strong>
          {TURN_LABELS.get(turn.state) ??
            t("ui.spaces.chat.ChatTurnStatus.etat_de_generation_non_recon_1464cb")}
        </strong>
      </div>
      {turn.reason ? (
        <>
          <p>
            {TURN_REASONS.get(turn.reason) ??
              (isRemote
                ? t("ui.spaces.chat.ChatTurnStatus.le_service_unleash_n_a_pas_t_6fab4b")
                : t("ui.spaces.chat.ChatTurnStatus.le_service_local_n_a_pas_ter_290a82"))}
          </p>
          <details className="chat-technical">
            <summary data-testid="chat-turn-status-disclosure-motif-technique">
              {t("ui.components.ProviderProbeOutcome.motif_technique_aaa96b")}
            </summary>
            <code>{turn.reason}</code>
          </details>
        </>
      ) : null}
      {requested && active ? (
        <p role="status" data-testid="chat-turn-status-alert-arret-demande-en-attente-de">
          {isRemote
            ? t("ui.spaces.chat.ChatTurnStatus.arret_demande_en_attente_de__360655")
            : t("ui.spaces.chat.ChatTurnStatus.arret_demande_en_attente_de__71577f")}
        </p>
      ) : null}
      {turn.state === "outcome_unknown" ? (
        <p>{t("ui.spaces.chat.ChatTurnStatus.verifiez_le_resultat_avant_t_9f19a5")}</p>
      ) : null}
      <div className="chat-inline">
        {active && allowStop ? (
          <Button
            className="control-button"
            isDisabled={locked}
            onPress={() => void stop()}
            data-testid="chat-turn-status-btn-lecture-de-la-generation"
          >
            {reading
              ? t("ui.spaces.chat.ChatTurnStatus.lecture_de_la_generation_e2cc20")
              : requested
                ? t("ui.spaces.chat.ChatTurnStatus.arret_demande_ca7c70")
                : t("ui.spaces.chat.ChatTurnStatus.arreter_1b1cd2")}
          </Button>
        ) : null}
        {(turn.state === "failed" || turn.state === "cancelled") && allowRetry ? (
          <>
            <Button
              className="control-button"
              onPress={onRetry}
              data-testid="chat-turn-status-btn-reprendre-cette-question"
            >
              {t("ui.spaces.ChatSpace.reprendre_cette_question_239972")}{" "}
            </Button>
            {onDirectRetry ? (
              <Button
                className="control-button control-button-primary"
                data-testid="chat-turn-retry-direct"
                onPress={onDirectRetry}
              >
                {t("m321.chat.retryDirect")}
              </Button>
            ) : null}
          </>
        ) : null}
        {(() => {
          const blockKind =
            turn.reason === "BUDGET_EXHAUSTED"
              ? "quota"
              : turn.reason === "MODEL_CALLS_FORBIDDEN"
                ? "model"
                : inferAiGuardBlockKind(turn.reason);
          return blockKind ? (
            <AiGuardBlockCta
              kind={blockKind}
              workspaceId={projectId}
              domain={extractDomainFromErrorText(turn.reason)}
              query={turn.model}
              compact
            />
          ) : null;
        })()}
        {!active || error ? (
          <Button
            className="chat-text-button"
            onPress={onRefresh}
            data-testid="chat-turn-status-btn-actualiser-le-fil"
          >
            {t("ui.spaces.chat.ChatTurnStatus.actualiser_le_fil_4e8f73")}{" "}
          </Button>
        ) : null}
      </div>
      {(turn.state === "failed" || turn.state === "cancelled") && !allowRetry ? (
        <p className="chat-muted">
          {retryDisabledReason ??
            (readOnlySession
              ? t("ui.spaces.chat.ChatTurnStatus.reprise_indisponible_en_sess_50d7dc")
              : t("ui.spaces.chat.ChatTurnStatus.reprise_indisponible_dans_l__2f0cf4"))}
        </p>
      ) : null}
      {error ? (
        <p role="alert" data-testid="chat-turn-status-alert-item-l260">
          {error}
        </p>
      ) : null}
      <CommandFeedbackBox
        state={command.state}
        testId="chat-stop-feedback"
        onInspectReceipt={() => void command.inspectReceipt()}
        onRetryPreserved={() => {
          void command.retryPreserved().then((accepted) => {
            if (accepted) setRequested(true);
          });
        }}
      />
    </section>
  );
}
