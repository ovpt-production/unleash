// SPDX-License-Identifier: Apache-2.0

import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import type { ProviderProfileRow } from "../../ipc/providerProfileViews";
import { resolveSovereigntyTier } from "../ui/PlacementBadge";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";
import { t, useI18n } from "../../i18n";

export function ProviderFleetChart({
  profiles,
  qualifiedReferences,
  checkedReferences,
  suspendedCount = 0,
}: {
  readonly profiles: readonly ProviderProfileRow[];
  readonly qualifiedReferences?: ReadonlySet<string> | undefined;
  readonly checkedReferences?: ReadonlySet<string> | undefined;
  readonly suspendedCount?: number;
}) {
  useI18n();
  const animate = !prefersReducedMotion();
  let localReady = 0;
  let localPending = 0;
  let localUnchecked = 0;
  let selfHostedReady = 0;
  let selfHostedPending = 0;
  let selfHostedUnchecked = 0;
  let cloudReady = 0;
  let cloudPending = 0;
  let cloudUnchecked = 0;

  for (const profile of profiles) {
    const tier = resolveSovereigntyTier(profile.placementClass, profile.dataLocality) ?? "local";
    const isReady =
      profile.qualification === "not_required" ||
      profile.qualification === "qualified" ||
      profile.qualification === "ready" ||
      (qualifiedReferences?.has(profile.reference) ?? false);
    const isUnchecked =
      !isReady && checkedReferences !== undefined && !checkedReferences.has(profile.reference);
    if (tier === "local") {
      if (isReady) localReady += 1;
      else if (isUnchecked) localUnchecked += 1;
      else localPending += 1;
    } else if (tier === "self_hosted") {
      if (isReady) selfHostedReady += 1;
      else if (isUnchecked) selfHostedUnchecked += 1;
      else selfHostedPending += 1;
    } else {
      if (isReady) cloudReady += 1;
      else if (isUnchecked) cloudUnchecked += 1;
      else cloudPending += 1;
    }
  }

  const totalReady = localReady + selfHostedReady + cloudReady;
  const totalPending = localPending + selfHostedPending + cloudPending;
  const totalUnchecked = localUnchecked + selfHostedUnchecked + cloudUnchecked;
  const totalChecked = profiles.length - totalUnchecked;
  const totalSovereign =
    localReady +
    localPending +
    localUnchecked +
    selfHostedReady +
    selfHostedPending +
    selfHostedUnchecked;
  const sovereignPct =
    profiles.length > 0 ? Math.round((totalSovereign / profiles.length) * 100) : 0;

  const data = [
    { tier: "Locaux", ready: localReady, pending: localPending, unchecked: localUnchecked },
    {
      tier: t("ui.components.charts.ProviderFleetChart.auto_heberges_7fa5cf"),
      ready: selfHostedReady,
      pending: selfHostedPending,
      unchecked: selfHostedUnchecked,
    },
    { tier: "Cloud", ready: cloudReady, pending: cloudPending, unchecked: cloudUnchecked },
  ];

  return (
    <figure
      className="ui-chart-card ui-chart-card-compact"
      data-testid="provider-fleet-chart"
      aria-label={`Flotte de ${String(profiles.length)} profils IA actifs : ${String(totalReady)} prêts${totalUnchecked > 0 ? ` sur ${String(totalChecked)} profils vérifiés` : ""}, ${String(totalPending)} à qualifier${totalUnchecked > 0 ? `, ${String(totalUnchecked)} non vérifiés` : ""}${suspendedCount > 0 ? `, ${String(suspendedCount)} suspendus` : ""}, ${String(sovereignPct)} pour cent souverains`}
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">
            {t("ui.components.charts.ProviderFleetChart.souverainete_qualification_d_b55e3d")}
          </span>
          <div className="ui-chart-metric-row">
            <strong className="ui-chart-metric-value tabular-nums">
              {totalUnchecked > 0
                ? `${String(totalReady)} / ${String(totalChecked)}`
                : `${String(totalReady)} / ${String(profiles.length)}`}
            </strong>
            <span className="ui-chart-metric-unit">
              {totalUnchecked > 0
                ? t("ui.components.charts.ProviderFleetChart.prets_sur_p0_p1_p2_au_total_efa3c7", {
                    p0: String(totalChecked),
                    p1: totalChecked > 1 ? "profils vérifiés" : "profil vérifié",
                    p2: String(profiles.length),
                  })
                : t("ui.components.charts.ProviderFleetChart.profils_qualifies_ce67e8")}
            </span>
          </div>
        </div>
        <span
          className="ui-chart-pill tabular-nums"
          data-testid="provider-fleet-chart-badge-local-auto-heberge"
        >
          {sovereignPct}
          {t("ui.components.charts.ProviderFleetChart.local_auto_heberge_a4c7cf")}
        </span>
      </div>

      <ChartFrame height={152} defaultWidth={340}>
        {({ width, height }) => (
          <BarChart
            width={width}
            height={height}
            data={data}
            margin={{ top: 8, right: 8, left: -20, bottom: 0 }}
          >
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
            <XAxis
              dataKey="tier"
              tick={{ fill: "var(--color-text-secondary)", fontSize: 12 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              allowDecimals={false}
              tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              width={36}
            />
            <Tooltip
              cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.6 }}
              contentStyle={CHART_TOOLTIP_STYLE}
              labelStyle={CHART_TOOLTIP_LABEL_STYLE}
              itemStyle={CHART_TOOLTIP_ITEM_STYLE}
            />
            <Bar
              dataKey="ready"
              name="Prêts"
              stackId="fleet"
              fill="var(--color-success)"
              radius={[0, 0, 0, 0]}
              maxBarSize={44}
              isAnimationActive={animate}
            />
            <Bar
              dataKey="pending"
              name="À qualifier"
              stackId="fleet"
              fill="var(--chart-series-amber)"
              radius={totalUnchecked > 0 ? [0, 0, 0, 0] : [6, 6, 0, 0]}
              maxBarSize={44}
              isAnimationActive={animate}
            />
            {totalUnchecked > 0 ? (
              <Bar
                dataKey="unchecked"
                name="Non vérifiés"
                stackId="fleet"
                fill="var(--color-text-secondary)"
                radius={[6, 6, 0, 0]}
                maxBarSize={44}
                isAnimationActive={animate}
              />
            ) : null}
          </BarChart>
        )}
      </ChartFrame>

      <figcaption className="ui-chart-legend">
        <span className="ui-chart-legend-item">
          <span className="ui-chart-dot ui-chart-dot-success" aria-hidden="true" />
          {t("ui.components.charts.ProviderFleetChart.prets_035a19")} {totalReady}
        </span>
        <span className="ui-chart-legend-item">
          <span className="ui-chart-dot ui-chart-dot-amber" aria-hidden="true" />
          {t("ui.components.charts.ProviderFleetChart.a_qualifier_fffaca")} {totalPending}
        </span>
        {totalUnchecked > 0 ? (
          <span className="ui-chart-legend-item">
            <span className="ui-chart-dot" aria-hidden="true" />
            {t("ui.components.charts.ProviderFleetChart.non_verifies_dc8380")} {totalUnchecked}
          </span>
        ) : null}
        {suspendedCount > 0 ? (
          <span className="ui-chart-legend-item">
            <span className="ui-chart-dot" aria-hidden="true" />
            {t("ui.components.charts.ProviderFleetChart.suspendus_0580e1")} {suspendedCount}
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}
