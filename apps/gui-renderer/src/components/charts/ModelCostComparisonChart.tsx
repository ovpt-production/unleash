// SPDX-License-Identifier: Apache-2.0

import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import { formatLocalizedNumber } from "../../i18n/formatters";
import { isEnterprisePolicyLocked, type DynamicModelEntry } from "../../ipc/enterpriseCatalog";
import { placementBadgeLabel, type ProviderProfileRow } from "../../ipc/providerProfileViews";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import { estimateModelUsdPerMillion } from "../ui/modelCatalog";
import { resolveSovereigntyTier } from "../ui/PlacementBadge";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";
import { t, useI18n } from "../../i18n";

type CostRow = {
  readonly model: string;
  readonly fullName?: string;
  readonly placement?: string;
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly tier: "local" | "self_hosted" | "cloud";
};

function getCloudReferenceBars(): readonly CostRow[] {
  const refSuffix = t("ui.components.charts.ModelCostComparisonChart.reference_suffix");
  return [
    { model: `Gemini Flash (${refSuffix})`, inputUsd: 0.15, outputUsd: 0.6, tier: "cloud" },
    { model: `GPT-5 Mini (${refSuffix})`, inputUsd: 0.25, outputUsd: 1.0, tier: "cloud" },
    { model: `Claude Haiku (${refSuffix})`, inputUsd: 0.8, outputUsd: 4.0, tier: "cloud" },
  ];
}

function getReferenceComparison(): readonly CostRow[] {
  return [
    {
      model: t("ui.components.charts.ModelCostComparisonChart.modele_local_fade8f"),
      inputUsd: 0,
      outputUsd: 0,
      tier: "local",
    },
    ...getCloudReferenceBars(),
  ];
}

function compactModelChartLabel(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("nemotron-3.5")) return "Nemotron 3.5";
  if (lower.startsWith("claude-haiku-5-5")) return "Haiku 5.5";
  if (lower.startsWith("claude-haiku")) return "Claude Haiku";
  if (lower.startsWith("grok-4.20")) return "Grok 4.20";
  if (lower.startsWith("grok-4.3")) return "Grok 4.3";
  if (lower.startsWith("grok-4.5")) return "Grok 4.5";
  if (lower.startsWith("grok-4.6")) return "Grok 4.6";
  if (lower.startsWith("grok-4.7")) return "Grok 4.7";
  if (lower.startsWith("qwen2.5-coder")) return "Qwen2.5 Coder";
  if (modelId.length <= 14) return modelId;
  return `${modelId.slice(0, 12)}…`;
}

export function ModelCostComparisonChart({
  profiles = [],
  dynamicModels = [],
}: {
  readonly profiles?: readonly ProviderProfileRow[];
  readonly dynamicModels?: readonly DynamicModelEntry[];
}) {
  useI18n();
  const animate = !prefersReducedMotion();
  const runtime = useRuntimeContext();
  const enterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    !runtime.allowLocalApiKeys;
  const localOnly = runtime.localOnlyEnforced;
  const hideCloudReferences = localOnly || enterpriseLocked;

  const activeProfiles = profiles.filter((p) => p.subjectStatus !== "revoked");
  const dynamicRows: CostRow[] = dynamicModels.map((entry) => ({
    model: compactModelChartLabel(entry.display_name || entry.id),
    fullName: entry.display_name || entry.id,
    placement: entry.provider,
    inputUsd: 0,
    outputUsd: 0,
    tier: "self_hosted",
  }));
  const profileRows: CostRow[] =
    dynamicRows.length > 0
      ? dynamicRows
      : activeProfiles.map((profile) => {
          const tier =
            resolveSovereigntyTier(profile.placementClass, profile.dataLocality) ?? "local";
          const est = estimateModelUsdPerMillion(profile.model, tier);
          const shortName = compactModelChartLabel(profile.model);
          return {
            model: shortName,
            fullName: profile.model,
            placement:
              placementBadgeLabel(profile.placementClass, profile.dataLocality) ??
              t("ui.components.charts.ModelCostComparisonChart.non_precise_43f01d"),
            inputUsd: est.input,
            outputUsd: est.output,
            tier,
          };
        });

  const allLocalZero =
    profileRows.length > 0 && profileRows.every((r) => r.inputUsd === 0 && r.outputUsd === 0);
  const withReferences = allLocalZero && !hideCloudReferences;
  const rows: CostRow[] =
    profileRows.length === 0
      ? hideCloudReferences
        ? [
            {
              model: enterpriseLocked
                ? t("ui.components.charts.ModelCostComparisonChart.modeles_entreprise_a26d8e")
                : t("ui.components.charts.ModelCostComparisonChart.modele_local_fade8f"),
              inputUsd: 0,
              outputUsd: 0,
              tier: enterpriseLocked ? "self_hosted" : "local",
            },
          ]
        : [...getReferenceComparison()]
      : withReferences
        ? [...profileRows.slice(0, 3), ...getCloudReferenceBars()]
        : profileRows.slice(0, 6);

  const needsKey = new Set(rows.map((row) => row.model)).size !== rows.length;
  const chartRows = rows.map((row, index) => ({
    ...row,
    tick: needsKey ? "M" + String(index + 1) : row.model,
    rowKey: `${needsKey ? "M" + String(index + 1) : row.model}-${String(index)}`,
  }));
  const freeCount = profileRows.filter((r) => r.inputUsd === 0 && r.outputUsd === 0).length;

  return (
    <figure
      className="ui-chart-card ui-chart-card-compact"
      data-testid="model-cost-chart"
      aria-label={t(
        "ui.components.charts.ModelCostComparisonChart.comparatif_des_couts_indicat_e25626",
      )}
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">
            {t("ui.components.charts.ModelCostComparisonChart.comparatif_cout_consommation_9f9112")}
          </span>
          <div className="ui-chart-metric-row">
            <strong className="ui-chart-metric-value">
              {profileRows.length === 0 || allLocalZero
                ? "0,00 $"
                : `${String(freeCount)} / ${String(profileRows.length)}`}
            </strong>
            <span className="ui-chart-metric-unit">
              {allLocalZero
                ? enterpriseLocked
                  ? t(
                      "ui.components.charts.ModelCostComparisonChart.gouvernes_par_votre_entrepri_b4e7bb",
                    )
                  : localOnly
                    ? "sans frais API cloud (mode souverain)"
                    : t(
                        "ui.components.charts.ModelCostComparisonChart.en_local_vs_modeles_cloud_de_c707e7",
                      )
                : profileRows.length > 0
                  ? t(
                      "ui.components.charts.ModelCostComparisonChart.modeles_locaux_ou_internes_s_edfe9a",
                    )
                  : enterpriseLocked
                    ? t(
                        "ui.components.charts.ModelCostComparisonChart.gouvernes_par_votre_entrepri_c0a93c",
                      )
                    : localOnly
                      ? "en local (mode souverain)"
                      : t(
                          "ui.components.charts.ModelCostComparisonChart.en_local_references_cloud_af_ee2390",
                        )}
            </span>
          </div>
        </div>
        <span
          className="ui-chart-pill"
          data-testid="model-cost-comparison-chart-badge-entree-vs-sortie"
        >
          {t("ui.components.charts.ModelCostComparisonChart.entree_vs_sortie_540102")}
        </span>
        {profileRows.length >
        rows.length - (withReferences ? getCloudReferenceBars().length : 0) ? (
          <span className="ui-chart-caption">
            {withReferences
              ? t(
                  "ui.components.charts.ModelCostComparisonChart.graphique_limite_aux_trois_p_e16111",
                )
              : t(
                  "ui.components.charts.ModelCostComparisonChart.graphique_limite_aux_six_pre_9025f8",
                )}
          </span>
        ) : null}
      </div>

      <ChartFrame height={184} defaultWidth={360}>
        {({ width, height }) => (
          <BarChart
            width={width}
            height={height}
            data={chartRows}
            margin={{ top: 10, right: 12, left: 6, bottom: 14 }}
          >
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
            <XAxis
              dataKey="tick"
              interval={0}
              padding={{ left: 8, right: 8 }}
              tickMargin={6}
              tick={{ fill: "var(--color-text-secondary)", fontSize: 10 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              unit="$"
              width={48}
            />
            <Tooltip
              cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.6 }}
              labelFormatter={(label, payload) => {
                const first = payload[0] as { payload?: CostRow } | undefined;
                const fallback =
                  typeof label === "string" || typeof label === "number" ? String(label) : "";
                return first?.payload?.fullName ?? first?.payload?.model ?? fallback;
              }}
              contentStyle={CHART_TOOLTIP_STYLE}
              labelStyle={CHART_TOOLTIP_LABEL_STYLE}
              itemStyle={CHART_TOOLTIP_ITEM_STYLE}
            />
            <Bar
              dataKey="inputUsd"
              name="Entrée (USD/1M)"
              fill="var(--chart-series-indigo)"
              radius={[4, 4, 0, 0]}
              maxBarSize={26}
              isAnimationActive={animate}
            />
            <Bar
              dataKey="outputUsd"
              name="Sortie (USD/1M)"
              fill="var(--chart-series-primary)"
              radius={[4, 4, 0, 0]}
              maxBarSize={26}
              isAnimationActive={animate}
            />
          </BarChart>
        )}
      </ChartFrame>

      <div style={{ overflowX: "auto" }}>
        <table>
          <caption>
            {t("ui.components.charts.ModelCostComparisonChart.tarifs_indicatifs_en_usd_1m__d13ca8")}
          </caption>
          <thead>
            <tr>
              <th scope="col">
                {t("ui.components.charts.ModelCostComparisonChart.repere_22eea0")}
              </th>
              <th scope="col">{t("ui.components.CloudProviderProfileForm.modele_985317")}</th>
              <th scope="col">Placement</th>
              <th scope="col">
                {t("ui.components.charts.ModelCostComparisonChart.entree_0ab59c")}
              </th>
              <th scope="col">
                {t("ui.components.charts.ModelCostComparisonChart.sortie_fbd00e")}
              </th>
            </tr>
          </thead>
          <tbody>
            {chartRows.map((row) => (
              <tr key={row.rowKey}>
                <th scope="row">{row.tick}</th>
                <td style={{ overflowWrap: "anywhere" }}>{row.fullName ?? row.model}</td>
                <td>
                  {row.placement ??
                    t("ui.components.charts.ModelCostComparisonChart.reference_f8130b")}
                </td>
                <td>{formatLocalizedNumber(row.inputUsd, { maximumFractionDigits: 8 })}</td>
                <td>{formatLocalizedNumber(row.outputUsd, { maximumFractionDigits: 8 })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <figcaption className="ui-chart-legend">
        <span className="ui-chart-legend-item">
          <span className="ui-chart-dot ui-chart-dot-indigo" aria-hidden="true" />
          {t("ui.components.charts.ModelCostComparisonChart.jetons_d_entree_91e73f")}{" "}
        </span>
        <span className="ui-chart-legend-item">
          <span className="ui-chart-dot ui-chart-dot-primary" aria-hidden="true" />
          {t("ui.components.charts.ModelCostComparisonChart.jetons_de_sortie_88204b")}{" "}
        </span>
      </figcaption>
    </figure>
  );
}
