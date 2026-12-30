// SPDX-License-Identifier: Apache-2.0
import type { LatestProbeOutcome } from "../ipc/providerProfileViews";
import {
  probeOutcomeLabel,
  probePhaseLabel,
  probeReasonLabel,
} from "../ipc/providerProbePresentation";
import { HumanTime } from "./ui/HumanTime";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

export function ProviderProbeOutcome({
  outcome,
  inDetailView = false,
}: {
  outcome: LatestProbeOutcome | null;
  inDetailView?: boolean;
}) {
  useI18n();
  if (!outcome)
    return (
      <p className="space-muted provider-outcome">
        {t("ui.components.ProviderProbeOutcome.aucune_sonde_enregistree_f30015")}
      </p>
    );
  const reason = probeReasonLabel(outcome.reason);
  const missingReasonGuidance =
    reason === null &&
    (outcome.outcome === "refused" || outcome.outcome === "failed" || outcome.outcome === "unknown")
      ? outcome.outcome === "refused"
        ? inDetailView
          ? t("ui.components.ProviderProbeOutcome.aucun_motif_de_refus_n_a_ete_c9c68e")
          : t("ui.components.ProviderProbeOutcome.aucun_motif_de_refus_n_a_ete_ac9079")
        : outcome.outcome === "failed"
          ? inDetailView
            ? t("ui.components.ProviderProbeOutcome.aucun_motif_d_echec_n_a_ete__e821d7")
            : t("ui.components.ProviderProbeOutcome.aucun_motif_d_echec_n_a_ete__8ec876")
          : inDetailView
            ? t("ui.components.ProviderProbeOutcome.resultat_non_confirme_sans_m_46da87")
            : t("ui.components.ProviderProbeOutcome.resultat_non_confirme_sans_m_038e8d")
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
          title={t("ui.components.ProviderProbeOutcome.motif_technique_aaa96b")}
          entries={[{ label: "Code", value: outcome.reason }]}
        />
      ) : null}
    </div>
  );
}
