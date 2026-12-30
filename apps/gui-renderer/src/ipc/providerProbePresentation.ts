// SPDX-License-Identifier: Apache-2.0
import type { LatestProbeOutcome } from "./providerProfileViews";
import { t } from "../i18n";

const PHASES: Readonly<Record<string, string>> = {
  get validate_config() {
    return t("ui.components.ProviderProfilesPanel.configuration_754164");
  },
  connect: "Connexion",
  inventory: "Inventaire",
  get generation_probe() {
    return t("ui.components.ProviderProfilesPanel.generation_27d4d5");
  },
};
const OUTCOMES: Readonly<Record<string, string>> = {
  get succeeded() {
    return t("ui.ipc.providerProbePresentation.sonde_reussie_519bf1");
  },
  get refused() {
    return t("ui.ipc.providerProbePresentation.sonde_refusee_07a95e");
  },
  get pending() {
    return t("ui.ipc.providerProbePresentation.sonde_en_cours_6ea0cd");
  },
  get unknown() {
    return t("ui.ipc.providerProbePresentation.resultat_inconnu_e6f2ac");
  },
  get failed() {
    return t("ui.ipc.providerProbePresentation.sonde_en_echec_b4087e");
  },
};
const REASONS: Readonly<Record<string, string>> = {
  get authorization_denied() {
    return t("ui.ipc.providerProbePresentation.l_autorisation_de_lancer_la__7c78de");
  },
  get daemon_draining() {
    return t("ui.ipc.providerProbePresentation.la_sonde_a_ete_interrompue_p_8313d7");
  },
  get deadline_expired() {
    return t("ui.ipc.providerProbePresentation.le_delai_autorise_pour_la_so_6f47fa");
  },
  get policy_changed() {
    return t("ui.ipc.providerProbePresentation.la_politique_a_change_avant__fa82ac");
  },
  get pre_dispatch_aborted() {
    return t("ui.ipc.providerProbePresentation.la_sonde_a_ete_interrompue_a_0856dd");
  },
  get provider_probe_preparing() {
    return t("ui.ipc.providerProbePresentation.la_sonde_est_en_preparation_4439ca");
  },
  get provider_probe_transport_unqualified() {
    return t("ui.ipc.providerProbePresentation.la_connexion_au_serveur_doit_9d8780");
  },
  get inference_locality_unknown() {
    return t("ui.ipc.providerProbePresentation.le_serveur_n_a_pas_pu_etre_a_8ad438");
  },
  get provider_probe_queue_deadline_expired() {
    return t("ui.ipc.providerProbePresentation.le_delai_d_attente_avant_exe_1919e9");
  },
  get provider_probe_deadline_expired() {
    return t("ui.ipc.providerProbePresentation.le_serveur_n_a_pas_repondu_d_70677f");
  },
  get provider_probe_cancelled() {
    return t("ui.ipc.providerProbePresentation.la_sonde_a_ete_arretee_cbe210");
  },
  get model_calls_forbidden() {
    return t("ui.ipc.providerProbePresentation.la_politique_interdit_les_ap_a34d78");
  },
  get provider_probe_mandate_expired() {
    return t("ui.ipc.providerProbePresentation.l_autorisation_de_cette_sond_7e9dae");
  },
  get provider_authentication_refused() {
    return t("ui.ipc.providerProbePresentation.authentification_refusee_par_75eb98");
  },
  get provider_access_refused() {
    return t("ui.ipc.providerProbePresentation.acces_refuse_par_le_fourniss_e812df");
  },
  get provider_model_unavailable() {
    return t("ui.ipc.providerProbePresentation.modele_introuvable_ou_indisp_49f018");
  },
  get provider_request_rejected() {
    return t("ui.ipc.providerProbePresentation.requete_rejetee_par_le_fourn_e3a2bb");
  },
  get provider_rate_limited() {
    return t("ui.ipc.providerProbePresentation.quota_ou_limite_de_debit_fou_6cdbc0");
  },
  get provider_rate_limited_unmapped() {
    return t("ui.ipc.providerProbePresentation.limite_de_debit_fournisseur__faf041");
  },
  get remote_probe_outcome_unknown() {
    return t("ui.ipc.providerProbePresentation.issue_distante_inconnue_reco_8505bb");
  },
  get tls_ca_untrusted() {
    return t("ui.ipc.providerProbePresentation.echec_tls_verifiez_le_certif_227bfe");
  },
  get tls_handshake_failed() {
    return t("ui.ipc.providerProbePresentation.echec_de_negociation_tls_mtl_5e419c");
  },
  get provider_oom() {
    return t("ui.ipc.providerProbePresentation.memoire_gpu_ram_saturee_oom__4ae067");
  },
  get out_of_memory() {
    return t("ui.ipc.providerProbePresentation.memoire_gpu_ram_saturee_oom__4ae067");
  },
};
export function probePhaseLabel(phase: string): string {
  return PHASES[phase] ?? "Sonde";
}
export function probeReasonLabel(reason: string | null): string | null {
  return reason ? (REASONS[reason] ?? "Consultez le motif technique.") : null;
}
export function probeOutcomeLabel(outcome: LatestProbeOutcome | string): string {
  const value = typeof outcome === "string" ? outcome : outcome.outcome;
  return OUTCOMES[value] ?? t("ui.ipc.providerProbePresentation.resultat_non_renseigne_99c233");
}
