// SPDX-License-Identifier: Apache-2.0

import { t, useI18n } from "../../i18n";
import { getDateTimeFormatter } from "../../i18n/formatters";
import { civilDayIndex } from "../../utils/civilDay";

const EXACT_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "medium",
};

const SHORT_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
};

const SHORT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

function toDate(value: string | number | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatRelativeTimeFr(
  value: string | number | Date,
  nowMs = Date.now(),
  options?: { readonly includeFutureTime?: boolean },
): string {
  const date = toDate(value);
  if (!date) {
    return typeof value === "string" ? value : t("time.unknownDate");
  }
  const diffSeconds = Math.round((nowMs - date.getTime()) / 1000);
  if (diffSeconds < 0) {
    const aheadMin = Math.round(Math.abs(diffSeconds) / 60);
    if (aheadMin < 1) return t("time.inFewSeconds");
    if (aheadMin < 60) return t("time.inMinutes", { count: aheadMin });
    return options?.includeFutureTime
      ? getDateTimeFormatter("human-short-datetime", SHORT_DATE_TIME_OPTIONS).format(date)
      : getDateTimeFormatter("human-short-date", SHORT_DATE_OPTIONS).format(date);
  }
  if (diffSeconds < 45) return t("time.justNow");
  const diffMin = Math.round(diffSeconds / 60);
  if (diffMin < 60) return t("time.minutesAgo", { count: diffMin });
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return t("time.hoursAgo", { count: diffHours });
  const diffDays = civilDayIndex(nowMs) - civilDayIndex(date.getTime());
  if (diffDays === 0) return t("time.today");
  if (diffDays === 1) return t("time.yesterday");
  if (diffDays === 2) return t("time.twoDaysAgo");
  if (diffDays < 30) return t("time.daysAgo", { count: diffDays });
  return getDateTimeFormatter("human-short-date", SHORT_DATE_OPTIONS).format(date);
}

export function formatExactTimeFr(value: string | number | Date): string {
  const date = toDate(value);
  if (!date) return typeof value === "string" ? value : "";
  return getDateTimeFormatter("human-exact-date", EXACT_DATE_OPTIONS).format(date);
}

export function HumanTime({
  value,
  className,
  prefix,
}: {
  readonly value: string | number | Date;
  readonly className?: string;
  readonly prefix?: string;
}) {
  // Subscribe to locale changes so relative & exact times re-render immediately
  useI18n();
  const date = toDate(value);
  if (!date) {
    return (
      <span className={className}>{typeof value === "string" ? value : t("time.unknownDate")}</span>
    );
  }
  const iso = date.toISOString();
  const exact = formatExactTimeFr(date);
  const relative = formatRelativeTimeFr(date, Date.now(), { includeFutureTime: true });
  return (
    <time
      dateTime={iso}
      title={`${exact} (${iso})`}
      className={className ? `human-time ${className}` : "human-time"}
    >
      {prefix ? `${prefix} ${relative}` : relative}
    </time>
  );
}
