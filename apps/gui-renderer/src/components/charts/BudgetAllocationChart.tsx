// SPDX-License-Identifier: Apache-2.0

import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import { formatUsdMicros } from "../../ipc/usdAmount";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";

type CategoryTickProps = {
  readonly x?: string | number;
  readonly y?: string | number;
  readonly payload?: { readonly value?: string | number };
};

function SingleLineYAxisTick({ x = 0, y = 0, payload }: CategoryTickProps) {
  return (
    <g transform={`translate(${String(x)},${String(y)})`}>
      <text x={-6} y={0} dy={4} textAnchor="end" fill="var(--color-text-secondary)" fontSize={12}>
        {payload?.value ?? ""}
      </text>
    </g>
  );
}

function formatBudgetAxisTick(usdValue: number): string {
  if (!Number.isFinite(usdValue) || usdValue === 0) {
    return "0 $US";
  }
  const abs = Math.abs(usdValue);
  const maxDigits = abs < 0.01 ? 7 : 2;
  const minDigits = abs >= 0.01 && !Number.isInteger(usdValue) ? 2 : 0;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
  }).format(usdValue);
}

export function BudgetAllocationChart({
  previewLimitUsd = null,
  previewLimitMicros = null,
  currentLimitMicros = null,
  modelPolicyCount,
  policyReadState = "complete",
}: {
  readonly previewLimitUsd?: number | null;
  readonly previewLimitMicros?: number | null;
  readonly currentLimitMicros?: number | null;
  readonly modelPolicyCount: number | null;
  readonly policyReadState?: "complete" | "loading" | "error" | "partial";
}) {
  const animate = !prefersReducedMotion();
  const requested =
    previewLimitMicros ??
    (previewLimitUsd !== null && previewLimitUsd >= 0
      ? Math.round(previewLimitUsd * 1_000_000)
      : null);
  const isPreview = requested !== null && requested >= 0 && Number.isSafeInteger(requested);
  const hasPersistedCurrent =
    currentLimitMicros !== null &&
    currentLimitMicros >= 0 &&
    Number.isSafeInteger(currentLimitMicros);
  const micros = isPreview ? requested : hasPersistedCurrent ? currentLimitMicros : 10_000_000;
  const baseLimit = micros / 1_000_000;
  const display = formatUsdMicros(micros);

  const policyPillLabel =
    policyReadState === "error" || policyReadState === "partial" || modelPolicyCount === null
      ? policyReadState === "loading"
        ? "Lecture en cours…"
        : "Indisponible / partiel"
      : `${String(modelPolicyCount)} ${modelPolicyCount > 1 ? "versions de politique lues" : "version de politique lue"}`;
  const policyPillUnavailable =
    policyReadState === "error" ||
    policyReadState === "partial" ||
    (modelPolicyCount === null && policyReadState !== "loading");

  // AUI-4898 : progression cohérente des paliers de vigilance (avertissement -> critique -> plafond).
  const data = [
    {
      label: "Alerte (70 %)",
      usd: baseLimit * 0.7,
      display: formatUsdMicros(micros, 7),
      fill: "var(--color-attention)",
    },
    {
      label: "Critique (90 %)",
      usd: baseLimit * 0.9,
      display: formatUsdMicros(micros, 9),
      fill: "var(--color-danger)",
    },
    {
      label: "Plafond",
      usd: baseLimit,
      display,
      fill: "var(--chart-series-primary)",
    },
  ];

  return (
    <figure
      className="ui-chart-card ui-chart-card-compact"
      data-testid="budget-allocation-chart"
      aria-description={data.map((row) => row.label + " " + row.display).join(" · ")}
      aria-label={`Paliers budgétaires sur la base de ${display}`}
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">
            {isPreview
              ? "Aperçu de modification des paliers"
              : hasPersistedCurrent
                ? "Plafond actuel (enregistré)"
                : "Modèle de paliers budgétaires (réf. 10 $)"}
          </span>
          <div className="ui-chart-metric-row">
            <strong className="ui-chart-metric-value tabular-nums">{display}</strong>
            <span className="ui-chart-metric-unit">plafond global USD</span>
          </div>
        </div>
        <span
          className="ui-chart-pill tabular-nums"
          data-testid={
            policyPillUnavailable ? "budget-policy-pill-unavailable" : "budget-policy-pill"
          }
        >
          {policyPillLabel}
        </span>
      </div>

      <ChartFrame height={148} defaultWidth={320}>
        {({ width, height }) => (
          <BarChart
            width={width}
            height={height}
            data={data}
            layout="vertical"
            margin={{ top: 4, right: 16, left: 0, bottom: 0 }}
          >
            <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="var(--color-border)" />
            <XAxis
              type="number"
              tickFormatter={formatBudgetAxisTick}
              tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              type="category"
              dataKey="label"
              width={120}
              interval={0}
              tick={<SingleLineYAxisTick />}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.6 }}
              formatter={(val) => [
                data.find((row) => row.usd === Number(val))?.display ?? "",
                "Montant",
              ]}
              contentStyle={CHART_TOOLTIP_STYLE}
              labelStyle={CHART_TOOLTIP_LABEL_STYLE}
              itemStyle={CHART_TOOLTIP_ITEM_STYLE}
            />
            <Bar dataKey="usd" radius={[0, 6, 6, 0]} barSize={18} isAnimationActive={animate} />
          </BarChart>
        )}
      </ChartFrame>
    </figure>
  );
}
