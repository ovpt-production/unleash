// SPDX-License-Identifier: Apache-2.0

import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";

export type OverviewChartDatum = {
  readonly label: string;
  readonly count: number;
  readonly tone: "primary" | "success" | "indigo" | "amber";
};

const TONE_FILL: ReadonlyMap<OverviewChartDatum["tone"], string> = new Map([
  ["primary", "var(--chart-series-primary)"],
  ["success", "var(--color-success)"],
  ["indigo", "var(--chart-series-indigo)"],
  ["amber", "var(--chart-series-amber)"],
]);

export type OverviewModelsStatus = "ready" | "loading" | "error" | "unknown";

export function OverviewActivityChart({
  data,
  qualifiedModels,
  totalModels,
  modelsStatus,
  scopeTitle = "Activité · tous les projets",
  modelsScopeLabel = null,
}: {
  readonly data: readonly OverviewChartDatum[];
  readonly qualifiedModels: number | null;
  readonly totalModels: number | null;
  readonly modelsStatus?: OverviewModelsStatus | undefined;
  readonly scopeTitle?: string | undefined;
  readonly modelsScopeLabel?: string | null | undefined;
}) {
  const animate = !prefersReducedMotion();
  const totalEntities = data.reduce((sum, item) => sum + item.count, 0);
  const maxCount = data.reduce((max, item) => Math.max(max, item.count), 0);
  const digitCount = Math.max(1, String(Math.ceil(maxCount)).length);
  // AUI-3179 : réserver une largeur suffisante pour les graduations à 2, 3 et 4 chiffres sans marge négative.
  const yAxisWidth = Math.max(40, digitCount * 9 + 16);
  const chartData = data.map((entry) => ({
    label: entry.label,
    count: entry.count,
    fill: TONE_FILL.get(entry.tone) ?? "var(--chart-series-primary)",
  }));
  const effectiveModelsStatus: OverviewModelsStatus =
    modelsStatus ?? (qualifiedModels === null || totalModels === null ? "unknown" : "ready");
  // AUI-4829 : accorder au singulier lorsqu’un seul modèle est répertorié.
  const modelsUnit = totalModels === 1 ? "modèle prêt" : "modèles prêts";
  const modelsPillLabel =
    effectiveModelsStatus === "loading"
      ? "Inventaire des modèles en cours…"
      : effectiveModelsStatus === "error"
        ? "Inventaire des modèles indisponible"
        : effectiveModelsStatus === "unknown" || qualifiedModels === null || totalModels === null
          ? "Inventaire des modèles inconnu"
          : `${String(qualifiedModels)}/${String(totalModels)} ${modelsUnit}`;
  const effectiveModelsScope = modelsScopeLabel ?? "portée courante";

  return (
    <figure
      className="ui-chart-card"
      data-testid="overview-activity-chart"
      aria-label={`${scopeTitle} : ${data.map((d) => `${d.label} ${String(d.count)}`).join(", ")} ; modèles (${effectiveModelsScope}) : ${modelsPillLabel}`}
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">{scopeTitle}</span>
          <div className="ui-chart-metric-row">
            <strong className="ui-chart-metric-value">{totalEntities}</strong>
            <span className="ui-chart-metric-unit">éléments suivis</span>
          </div>
        </div>
        <span className="ui-chart-pill" data-models-status={effectiveModelsStatus}>
          <span>{modelsPillLabel}</span>
          {modelsScopeLabel ? (
            <span className="space-muted" data-testid="overview-models-scope">
              {" "}
              · {modelsScopeLabel}
            </span>
          ) : null}
        </span>
      </div>

      <ChartFrame height={176} defaultWidth={340}>
        {({ width, height }) =>
          width < 320 ? (
            // AUI-3180 : à petite largeur mobile, présenter les quatre catégories horizontalement sans omission.
            <BarChart
              width={width}
              height={height}
              data={chartData}
              layout="vertical"
              margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
            >
              <CartesianGrid
                strokeDasharray="3 3"
                horizontal={false}
                stroke="var(--color-border)"
              />
              <XAxis
                type="number"
                allowDecimals={false}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                type="category"
                dataKey="label"
                width={82}
                interval={0}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.6 }}
                formatter={(val) => [String(val ?? 0), "Total"]}
                contentStyle={CHART_TOOLTIP_STYLE}
                labelStyle={CHART_TOOLTIP_LABEL_STYLE}
                itemStyle={CHART_TOOLTIP_ITEM_STYLE}
              />
              <Bar dataKey="count" radius={[0, 6, 6, 0]} barSize={18} isAnimationActive={animate} />
            </BarChart>
          ) : (
            <BarChart
              width={width}
              height={height}
              data={chartData}
              margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
            >
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
              <XAxis
                dataKey="label"
                interval={0}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 12 }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                allowDecimals={false}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
                width={yAxisWidth}
              />
              <Tooltip
                cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.6 }}
                formatter={(val) => [String(val ?? 0), "Total"]}
                contentStyle={CHART_TOOLTIP_STYLE}
                labelStyle={CHART_TOOLTIP_LABEL_STYLE}
                itemStyle={CHART_TOOLTIP_ITEM_STYLE}
              />
              <Bar
                dataKey="count"
                radius={[6, 6, 0, 0]}
                maxBarSize={42}
                isAnimationActive={animate}
              />
            </BarChart>
          )
        }
      </ChartFrame>

      <figcaption className="ui-chart-legend">
        {data.map((entry) => (
          <span key={entry.label} className="ui-chart-legend-item">
            <span className={`ui-chart-dot ui-chart-dot-${entry.tone}`} aria-hidden="true" />
            {entry.label} : {entry.count}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
