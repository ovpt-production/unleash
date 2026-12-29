// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Button } from "react-aria-components";
import type { ReasonCode } from "../../generated/ReasonCode";
import { number, record } from "../../ipc/projections";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { TransportAdapter } from "../../ipc/types";
import { CommandFeedbackBox, isRemoteRuntimeSession, useSpaceCommand } from "../shared";
import type { AssistantTurn } from "./chatViews";

const TURN_LABELS = new Map([
  ["queued", "En attente d’une place de génération"],
  ["running", "L’assistant prépare sa réponse"],
  ["failed", "La réponse n’a pas pu être produite"],
  ["cancelled", "Génération arrêtée"],
  ["outcome_unknown", "Résultat de génération inconnu"],
]);

const PROTOCOL_TURN_REASONS: Partial<Record<ReasonCode, string>> = {
  BUDGET_EXHAUSTED: "Le budget configuré pour ce modèle ou ce projet est atteint ou manquant.",
  MODEL_CALLS_FORBIDDEN: "La politique interdit les appels au modèle.",
  PRICING_UNKNOWN: "Ce modèle n’a pas de tarif connu.",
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
  const runtime = useRuntimeContext();
  const isRemote = isRemoteRuntimeSession(runtime);
  const localityBadge =
    turn.observedLocality === "local" || turn.observedLocality === "local_only"
      ? "Local observé"
      : !isRemote && turn.observedLocality === "approved_remote"
        ? "Distant approuvé"
        : !isRemote && turn.observedLocality === "remote"
          ? "Distant observé"
          : null;

  return (
    <div className="chat-provenance" aria-label="Provenance de la réponse">
      <span>{turn.model}</span>
      {localityBadge ? <span>{localityBadge}</span> : null}
      {turn.latencyMs === null ? null : (
        <span>
          {turn.latencyMs > 0 && turn.latencyMs < 1000
            ? `${turn.latencyMs.toLocaleString("fr-FR")} ms`
            : `${(turn.latencyMs / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} s`}
        </span>
      )}
      {turn.outputTokens === null ? null : (
        <span>
          {turn.outputTokens.toLocaleString("fr-FR")} jeton{turn.outputTokens > 1 ? "s" : ""} en
          sortie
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
  canStop,
  canRetry = true,
  retryDisabledReason,
}: {
  turn: AssistantTurn;
  transport: TransportAdapter;
  projectId: string | null;
  onRefresh: () => void;
  onRetry: () => void;
  canStop?: boolean;
  canRetry?: boolean;
  retryDisabledReason?: string | undefined;
}) {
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
          reason: "Arrêt demandé depuis la conversation",
        },
      });
      if (accepted) setRequested(true);
    } catch {
      setError("Impossible de relire la génération pour demander son arrêt. Actualisez le fil.");
    } finally {
      setReading(false);
    }
  }

  if (turn.state === "succeeded") return null;
  return (
    <section
      className="chat-turn-status"
      data-state={turn.state}
      aria-label="État de la réponse IA"
    >
      <div className="chat-turn-caption" role="status">
        {active ? <span className="chat-generation-indicator" aria-hidden="true" /> : null}
        <strong>{TURN_LABELS.get(turn.state) ?? "État de génération non reconnu"}</strong>
      </div>
      {turn.reason ? (
        <>
          <p>
            {TURN_REASONS.get(turn.reason) ??
              (isRemote
                ? "Le service Unleash n’a pas terminé cette génération. Consultez le motif technique."
                : "Le service local n’a pas terminé cette génération. Consultez le motif technique.")}
          </p>
          <details className="chat-technical">
            <summary>Motif technique</summary>
            <code>{turn.reason}</code>
          </details>
        </>
      ) : null}
      {requested && active ? (
        <p role="status">
          {isRemote
            ? "Arrêt demandé. En attente de confirmation du service."
            : "Arrêt demandé. En attente de confirmation du service local."}
        </p>
      ) : null}
      {turn.state === "outcome_unknown" ? (
        <p>Vérifiez le résultat avant tout nouvel envoi.</p>
      ) : null}
      <div className="chat-inline">
        {active && allowStop ? (
          <Button className="control-button" isDisabled={locked} onPress={() => void stop()}>
            {reading ? "Lecture de la génération…" : requested ? "Arrêt demandé" : "Arrêter"}
          </Button>
        ) : null}
        {(turn.state === "failed" || turn.state === "cancelled") && allowRetry ? (
          <Button className="control-button" onPress={onRetry}>
            Reprendre cette question
          </Button>
        ) : null}
        {!active || error ? (
          <Button className="chat-text-button" onPress={onRefresh}>
            Actualiser le fil
          </Button>
        ) : null}
      </div>
      {(turn.state === "failed" || turn.state === "cancelled") && !allowRetry ? (
        <p className="chat-muted">
          {retryDisabledReason ??
            (readOnlySession
              ? "Reprise indisponible en session de lecture seule."
              : "Reprise indisponible dans l’état actuel du fil.")}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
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
