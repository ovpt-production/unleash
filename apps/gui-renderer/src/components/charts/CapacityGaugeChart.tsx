// SPDX-License-Identifier: Apache-2.0

import { PolarAngleAxis, RadialBar, RadialBarChart, Tooltip } from "recharts";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";

/** AUI-4258 : distingue explicitement l’échelle plafond et le taux d’occupation de la limite configurée. */
export function formatCapacityTooltipEntry(
  val: number | string | undefined,
  seriesName: string | number | undefined,
  safeActive: number | null,
  safeConfigured: number,
  safeHardMax: number,
  activePct: number | null,
): [string, string] {
  const pctOfCeiling = `${String(val ?? 0)} % du plafond (${String(safeHardMax)})`;
  if (seriesName === "Exécutions actives") {
    const configuredPart =
      activePct !== null && safeActive !== null
        ? ` · ${String(activePct)} % de la limite configurée (${String(safeActive)}/${String(safeConfigured)})`
        : "";
    return [`${pctOfCeiling}${configuredPart}`, "Exécutions actives"];
  }
  return [
    `${pctOfCeiling} (${String(safeConfigured)}/${String(safeHardMax)})`,
    "Limite configurée",
  ];
}

export function CapacityGaugeChart({
  activeSlots,
  configuredLimit,
  hardMaxLimit = 50,
  controlReservedUnits,
  controlReserveMode,
  title = "Capacité d’admission",
  compact = false,
}: {
  readonly activeSlots: number | null;
  readonly configuredLimit: number;
  readonly hardMaxLimit?: number;
  readonly controlReservedUnits?: number | null;
  readonly controlReserveMode?: string | null;
  readonly title?: string;
  readonly compact?: boolean;
}) {
  const safeHardMax = Math.max(hardMaxLimit, 1);
  const safeConfigured = Math.min(Math.max(configuredLimit, 0), safeHardMax);
  const safeActive = activeSlots !== null ? Math.min(Math.max(activeSlots, 0), safeHardMax) : null;
  const configuredPct = Math.round((safeConfigured / safeHardMax) * 100);
  const activePct =
    safeActive !== null && safeConfigured > 0
      ? Math.min(100, Math.round((safeActive / safeConfigured) * 100))
      : null;

  const activeColor =
    activePct !== null && activePct >= 85
      ? "var(--color-danger)"
      : activePct !== null && activePct >= 65
        ? "var(--color-attention)"
        : "var(--color-success)";
  const gaugeData = [
    {
      name: "Limite configurée",
      value: configuredPct,
      fill: "var(--chart-series-primary)",
    },
    ...(safeActive !== null
      ? [
          {
            name: "Exécutions actives",
            value: Math.round((safeActive / safeHardMax) * 100),
            fill: activeColor,
          },
        ]
      : []),
  ];

  const animate = !prefersReducedMotion();
  const height = compact ? 156 : 184;

  return (
    <figure
      className={compact ? "ui-chart-card ui-chart-card-compact" : "ui-chart-card"}
      data-testid="capacity-gauge-chart"
      aria-label={
        safeActive !== null && activePct !== null
          ? `${title} : ${String(safeActive)} sur ${String(safeConfigured)} actives (${String(activePct)} % de la limite configurée), limite configurée ${String(safeConfigured)} sur ${String(safeHardMax)} (${String(configuredPct)} % du plafond)`
          : `${title} : limite configurée ${String(safeConfigured)} sur ${String(safeHardMax)} (${String(configuredPct)} % du plafond)`
      }
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">{title}</span>
          <div className="ui-chart-metric-row">
            <strong className="ui-chart-metric-value">
              {safeActive !== null
                ? `${String(safeActive)} / ${String(safeConfigured)}`
                : `${String(safeConfigured)} / ${String(safeHardMax)}`}
            </strong>
            <span className="ui-chart-metric-unit">
              {safeActive !== null
                ? `actives (plafond ${String(safeHardMax)})`
                : "places autorisées"}
            </span>
          </div>
        </div>
        {/* AUI-4828 : préciser que ce pourcentage porte sur la limite configurée, pas sur l’occupation active. */}
        <span className="ui-chart-pill" data-testid="capacity-configured-pill">
          Limite configurée · <span>{configuredPct}% du plafond</span>
        </span>
      </div>

      <ChartFrame height={height} defaultWidth={260} className="ui-chart-radial-wrap">
        {({ width, height: frameHeight }) => (
          <>
            <RadialBarChart
              width={width}
              height={frameHeight}
              cx="50%"
              cy="72%"
              innerRadius="54%"
              outerRadius="96%"
              barSize={compact ? 11 : 14}
              startAngle={180}
              endAngle={0}
              data={gaugeData}
            >
              <PolarAngleAxis type="number" domain={[0, 100]} angleAxisId={0} tick={false} />
              <RadialBar
                background={{ fill: "var(--chart-track)" }}
                dataKey="value"
                cornerRadius={8}
                isAnimationActive={animate}
              />
              <Tooltip
                formatter={(val, name) =>
                  formatCapacityTooltipEntry(
                    typeof val === "number" || typeof val === "string" ? val : undefined,
                    name,
                    safeActive,
                    safeConfigured,
                    safeHardMax,
                    activePct,
                  )
                }
                contentStyle={CHART_TOOLTIP_STYLE}
                labelStyle={CHART_TOOLTIP_LABEL_STYLE}
                itemStyle={CHART_TOOLTIP_ITEM_STYLE}
              />
            </RadialBarChart>
            <div className="ui-chart-radial-center" aria-hidden="true">
              <span className="ui-chart-radial-number">{safeConfigured}</span>
              <span className="ui-chart-radial-sub">sur {safeHardMax}</span>
            </div>
          </>
        )}
      </ChartFrame>

      <figcaption className="ui-chart-legend">
        <span className="ui-chart-legend-item">
          <span className="ui-chart-dot ui-chart-dot-primary" aria-hidden="true" />
          Limite : {safeConfigured} sur {safeHardMax}
        </span>
        {safeActive !== null ? (
          <span className="ui-chart-legend-item">
            <span
              className="ui-chart-dot"
              style={{ backgroundColor: activeColor }}
              aria-hidden="true"
            />
            En cours : {safeActive}
          </span>
        ) : null}
        {controlReservedUnits !== undefined && controlReservedUnits !== null ? (
          <span className="ui-chart-legend-item">
            <span className="ui-chart-dot ui-chart-dot-muted" aria-hidden="true" />
            Réserve : {controlReservedUnits}{" "}
            {controlReserveMode === "hard"
              ? "(dure)"
              : controlReserveMode === "soft"
                ? "(souple)"
                : ""}
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}
