// SPDX-License-Identifier: Apache-2.0
import type { LatestProbeOutcome } from "../ipc/providerProfileViews";
import {
  probeOutcomeLabel,
  probePhaseLabel,
  probeReasonLabel,
} from "../ipc/providerProbePresentation";
import { HumanTime } from "./ui/HumanTime";
import { TechnicalDetails } from "./ui/TechnicalDetails";

export function ProviderProbeOutcome({
  outcome,
  inDetailView = false,
}: {
  outcome: LatestProbeOutcome | null;
  inDetailView?: boolean;
}) {
  if (!outcome) return <p className="space-muted provider-outcome">Aucune sonde enregistrée.</p>;
  const reason = probeReasonLabel(outcome.reason);
  const missingReasonGuidance =
    reason === null &&
    (outcome.outcome === "refused" || outcome.outcome === "failed" || outcome.outcome === "unknown")
      ? outcome.outcome === "refused"
        ? inDetailView
          ? "Aucun motif de refus n’a été transmis par le service. Consultez l’historique des observations et les mandats ci-dessous."
          : "Aucun motif de refus n’a été transmis par le service. Ouvrez « Détails » pour consulter l’historique des observations et les mandats."
        : outcome.outcome === "failed"
          ? inDetailView
            ? "Aucun motif d’échec n’a été transmis par le service. Consultez l’historique des observations ci-dessous."
            : "Aucun motif d’échec n’a été transmis par le service. Ouvrez « Détails » pour consulter l’historique des observations."
          : inDetailView
            ? "Résultat non confirmé sans motif transmis. Consultez l’historique des observations ci-dessous."
            : "Résultat non confirmé sans motif transmis. Ouvrez « Détails » pour relire l’historique des observations."
      : null;
  return (
    <div className="provider-outcome" data-outcome={outcome.outcome}>
      <p>
        <strong>{probeOutcomeLabel(outcome)}</strong>
        <span> · {probePhaseLabel(outcome.phase)}</span>
      </p>
      {reason ? <p>{reason}</p> : null}
      {missingReasonGuidance ? <p className="space-muted">{missingReasonGuidance}</p> : null}
      {outcome.observedAt ? <HumanTime value={outcome.observedAt} /> : null}
      {outcome.reason ? (
        <TechnicalDetails
          title="Motif technique"
          entries={[{ label: "Code", value: outcome.reason }]}
        />
      ) : null}
    </div>
  );
}
