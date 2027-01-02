// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { getActiveIntlLocale } from "../i18n/formatters";
import "./catalogPresentation.css";
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

export function CatalogHeader({
  id,
  title,
  description,
  actions,
}: {
  id: string;
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  useI18n();
  return (
    <header className="catalog-header" data-testid="catalog-presentation-nav-item-l21">
      <div>
        <h1 id={id}>{title}</h1>
        <p>{description}</p>
      </div>
      {actions ? <div className="space-actions">{actions}</div> : null}
    </header>
  );
}

export function CatalogDetails({
  title,
  children,
  action = false,
}: {
  title: string;
  children: ReactNode;
  action?: boolean;
}) {
  useI18n();
  return (
    <UiDisclosure className={action ? "catalog-details catalog-action" : "catalog-details"}>
      <UiDisclosureSummary data-testid="catalog-presentation-disclosure-item-l43">
        {title}
      </UiDisclosureSummary>
      <div className="catalog-details-body">{children}</div>
    </UiDisclosure>
  );
}

function isCompactMetaValue(value: ReactNode): boolean {
  if (typeof value === "number") return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= 16 && !trimmed.includes("\n");
  }
  return false;
}

export function CatalogMeta({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  useI18n();
  return (
    <dl className="catalog-meta">
      {rows.map(([label, value]) => {
        const compact = isCompactMetaValue(value);
        return (
          <div key={label} data-compact={compact ? "true" : undefined}>
            <dt>{label}</dt>
            <dd>{value ?? t("ui.components.ui.StructuredDetailModal.non_renseigne_9ccfe1")}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function CatalogStatus({
  label,
  tone = "neutral",
}: {
  label: string;
  tone?: "neutral" | "success" | "attention" | "danger";
}) {
  useI18n();
  return (
    <span className="catalog-status" data-tone={tone}>
      {label}
    </span>
  );
}

export function CatalogSteps({
  labels,
  activeStep,
  label,
}: {
  labels: readonly string[];
  activeStep?: number;
  label: string;
}) {
  useI18n();
  return (
    <ol className="catalog-steps" aria-label={label}>
      {labels.map((step, index) => (
        <li
          key={`${String(index)}-${step}`}
          aria-current={activeStep === index ? "step" : undefined}
        >
          {step}
        </li>
      ))}
    </ol>
  );
}

export function fileLabel(path: string): string {
  return (
    path
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? path
  );
}

export function branchLabel(branch: string): string {
  return branch.replace(/^refs\/heads\//, "");
}

const sharedDateFormatters = new Map<string, Intl.DateTimeFormat>();

export function clearDateFormatterCache(): void {
  sharedDateFormatters.clear();
}

export function getSharedDateFormatter(
  locale?: string,
  dateStyle: "full" | "long" | "medium" | "short" = "medium",
  timeStyle: "full" | "long" | "medium" | "short" = "short",
  timeZone?: string,
): Intl.DateTimeFormat {
  const effectiveLocale = locale ?? getActiveIntlLocale();
  const key = `${effectiveLocale}|${dateStyle}|${timeStyle}|${timeZone ?? "default"}`;
  const existing = sharedDateFormatters.get(key);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat(effectiveLocale, {
    dateStyle,
    timeStyle,
    ...(timeZone ? { timeZone } : {}),
  });
  sharedDateFormatters.set(key, created);
  return created;
}

export function dateLabel(timestamp: number): string | null {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return getSharedDateFormatter().format(date);
}
