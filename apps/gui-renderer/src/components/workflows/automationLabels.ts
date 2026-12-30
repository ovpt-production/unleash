import { t } from "../../i18n"; // SPDX-License-Identifier: Apache-2.0

export function modeBadge(mode: string | null): { label: string; className: string } {
  if (mode === "forbidden" || mode === "replay_forbidden" || mode === "replay") {
    return {
      label: t("ui.components.workflows.automationLabels.sans_modele_replay_determini_dcd1d9"),
      className: "badge badge-success",
    };
  }
  if (mode === "allowed_bounded" || mode === "supervised") {
    return {
      label: "Supervision par blocs · allowed_bounded",
      className: "badge badge-attention",
    };
  }
  if (mode === "dev_workflow" || mode === "development") {
    return {
      label: t("ui.components.workflows.automationLabels.workflow_de_developpement_de_718374"),
      className: "badge",
    };
  }
  return {
    label: mode
      ? t("ui.components.workflows.automationLabels.mode_non_qualifie_p0_b3cbab", { p0: mode })
      : t("ui.components.workflows.automationLabels.politique_modele_non_renseig_9efa99"),
    className: "badge badge-unknown",
  };
}
