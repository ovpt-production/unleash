// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Skeleton } from "./Skeleton";
import { Button, Input, Label, SearchField } from "react-aria-components";
import { buildEventPage, demoEventWindows } from "../data/m0Fixtures";
import { t, useI18n, createLocalizedMap } from "../i18n";
import {
  formatLocalizedNumber,
  getDateTimeFormatter,
  getRelativeTimeFormatter,
} from "../i18n/formatters";
import {
  decodeActivitySnapshot,
  decodeSearchEventsPage,
  eventEnvelopeToTimelineItem,
} from "../ipc/connectedProjections";
import type {
  EventCursor,
  GuiQueryInput,
  StreamSubscription,
  TimelineEventItem,
  TransportAdapter,
} from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { ScrollText } from "lucide-react";
import { EmptyState } from "./ui/EmptyState";
import { StructuredDetailModal } from "./ui/StructuredDetailModal";
import { eventDescription, eventLabel as sharedEventLabel } from "./hierarchyData";
import { formatEnumLabel, readUrlSearchParam, useUrlSearchParamSync } from "../spaces/shared";
import "./VirtualRows.css";

type ConnectionStatusLabel = "connected" | "daemon non prêt" | "disconnected" | "connecting";

type TimelinePanelProps = {
  transport?: TransportAdapter;
  enabled?: boolean;
  demoMode?: boolean;
  compact?: boolean;
  connectionStatus?: ConnectionStatusLabel;
  projectId?: string | null;
  totalEvents?: number;
  pageSize?: number;
  laggingCount?: number | null;
  selectedEventId: string | null;
  onSelectEvent: (item: TimelineEventItem) => void;
  refreshSignal?: number;
};

const eventLabel = createLocalizedMap([
  ["RunCreated", "ui.components.TimelinePanel.execution_preparee_3f375d"],
  ["RunStarted", "ui.components.TimelinePanel.execution_demarree_73ce03"],
  ["RunPaused", "ui.components.TimelinePanel.execution_mise_en_pause_fd071e"],
  ["RunResumed", "ui.components.TimelinePanel.execution_reprise_4ec8db"],
  ["RunCancelled", "ui.components.TimelinePanel.execution_annulee_4e9d0d"],
  ["RunCompleted", "ui.components.TimelinePanel.execution_terminee_87930a"],
  ["WorkflowDraftCreated", "ui.components.TimelinePanel.brouillon_cree_5fbabb"],
  ["WorkflowDraftValidated", "ui.components.TimelinePanel.brouillon_verifie_59ea96"],
  ["WorkflowVersionPublished", "ui.components.TimelinePanel.version_du_workflow_publiee_713a35"],
  ["MissionCreated", "ui.components.TimelinePanel.mission_creee_f9fd28"],
  ["MissionAssigned", "ui.components.TimelinePanel.mission_attribuee_7f1cf8"],
  ["ProviderProfileConfigured", "ui.components.TimelinePanel.profil_de_modele_configure_c4ef37"],
  ["ProjectCreated", "ui.components.TimelinePanel.projet_cree_5867c8"],
  ["ProjectRevised", "ui.components.TimelinePanel.projet_mis_a_jour_cc40b0"],
  ["InvocationAdmitted", "ui.components.TimelinePanel.invocation_acceptee_891f2a"],
  ["ActionProposed", "ui.components.TimelinePanel.action_proposee_43fb84"],
  ["ActionAuthorized", "ui.components.TimelinePanel.action_autorisee_619891"],
  ["ActionDispatched", "ui.components.TimelinePanel.action_executee_7c6d6d"],
  ["ObservationRecorded", "ui.components.HierarchyPanel.observation_enregistree_a4d3a4"],
  ["CheckpointReached", "ui.components.HierarchyPanel.point_de_controle_atteint_4110a9"],
  ["CheckpointCreated", "ui.components.TimelinePanel.point_de_controle_cree_f06c4e"],
  ["IntegrationBlocked", "ui.components.HierarchyPanel.integration_bloquee_dd8d7f"],
  ["DocumentStaleDetected", "ui.components.TimelinePanel.document_obsolete_detecte_f49f2d"],
  ["OutcomeUnknown", "ui.components.TimelinePanel.issue_inconnue_e189f4"],
  ["ApprovalRequested", "ui.components.TimelinePanel.approbation_demandee_17830f"],
  ["ApprovalResolved", "ui.components.TimelinePanel.approbation_tranchee_bbdc09"],
]);

const DEMO_EVENT_TYPES = [
  "InvocationAdmitted",
  "ActionDispatched",
  "ObservationRecorded",
  "CheckpointReached",
  "IntegrationBlocked",
  "DocumentStaleDetected",
] as const;

const relativeTime = {
  format(value: number, unit: Intl.RelativeTimeFormatUnit): string {
    return getRelativeTimeFormatter("timeline-rel", { numeric: "auto" }).format(value, unit);
  },
};
const eventDate = {
  format(value: Date | number): string {
    return getDateTimeFormatter("timeline-date", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(value);
  },
};
const preciseEventTime = {
  format(value: Date | number): string {
    return getDateTimeFormatter("timeline-precise-time", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(value);
  },
};

function normalizeSearchText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function severityLabel(severity: TimelineEventItem["severity"]): string {
  if (severity === "danger") return t("ui.components.TimelinePanel.critique_6256de");
  if (severity === "attention") return "Attention";
  return "Info";
}

function severityAccessibleLabel(severity: TimelineEventItem["severity"]): string {
  if (severity === "danger") return t("ui.components.TimelinePanel.critique_6256de");
  if (severity === "attention") return "Attention";
  return t("ui.components.TimelinePanel.information_0eb5ed");
}

function severitySymbol(severity: TimelineEventItem["severity"]): string {
  if (severity === "danger") return "!";
  if (severity === "attention") return "▲";
  return "·";
}

function formatPreciseEventTime(iso: string): string | null {
  const timestamp = Date.parse(iso);
  return Number.isFinite(timestamp) ? preciseEventTime.format(timestamp) : null;
}

function demoSummaryForIndex(index: number, eventType: string): string {
  return `#${String(index + 1)} ${eventType} — lot-${String((index % 12) + 1)} (agent worker-${String((index % 977) + 1).padStart(4, "0")})`;
}

function computeDemoFilteredPage(
  query: string,
  sourceCount: number,
  pageSize: number,
  requestedOffset: number,
): {
  readonly totalEvents: number;
  readonly pageOffset: number;
  readonly lastOffset: number;
  readonly page: ReturnType<typeof buildEventPage>;
} {
  const trimmed = query.trim();
  if (!trimmed) {
    const lastOffset = Math.max(0, Math.floor((sourceCount - 1) / pageSize) * pageSize);
    const pageOffset = Math.min(lastOffset, Math.floor(requestedOffset / pageSize) * pageSize);
    return {
      totalEvents: sourceCount,
      pageOffset,
      lastOffset,
      page: buildEventPage(pageOffset, pageSize, "", sourceCount),
    };
  }
  const needle = trimmed.toLowerCase();
  const normalizedNeedle = normalizeSearchText(trimmed);
  const typeMatch = DEMO_EVENT_TYPES.map((eventType) => {
    const rawLower = eventType.toLowerCase();
    const frLabel = eventLabel.get(eventType) ?? eventType;
    const frLower = frLabel.toLowerCase();
    return (
      rawLower.includes(needle) ||
      frLower.includes(needle) ||
      normalizeSearchText(frLower).includes(normalizedNeedle)
    );
  });
  const tokens = normalizedNeedle.split(/\s+/).filter(Boolean);
  const canOnlyMatchType =
    /^[a-zà-öø-ÿœæ'\s]+$/i.test(trimmed) &&
    tokens.length > 0 &&
    !tokens.some(
      (token) => "lot".includes(token) || "agent".includes(token) || "worker".includes(token),
    );

  // Fast path identical to demoEventWindows when raw summary matches and no French label matched
  const matchedByFrenchLabel = typeMatch.some(
    (matched, idx) => matched && !(DEMO_EVENT_TYPES[idx] ?? "").toLowerCase().includes(needle),
  );
  if (!matchedByFrenchLabel) {
    const windows = demoEventWindows(trimmed, sourceCount, pageSize);
    const totalEvents = windows?.total ?? sourceCount;
    const lastOffset = Math.max(0, Math.floor((totalEvents - 1) / pageSize) * pageSize);
    const pageOffset = Math.min(lastOffset, Math.floor(requestedOffset / pageSize) * pageSize);
    const start = windows ? (windows.starts[pageOffset / pageSize] ?? sourceCount) : pageOffset;
    return {
      totalEvents,
      pageOffset,
      lastOffset,
      page: buildEventPage(start, pageSize, trimmed, sourceCount),
    };
  }

  const typeCount = DEMO_EVENT_TYPES.length;
  const starts: number[] = [];
  let total = 0;
  for (let index = 0; index < sourceCount; index++) {
    const typeIdx = index % typeCount;
    let matched = typeMatch[typeIdx] ?? false;
    if (!matched && !canOnlyMatchType) {
      const eventType = DEMO_EVENT_TYPES[typeIdx] ?? "InvocationAdmitted";
      const frLabel = eventLabel.get(eventType) ?? eventType;
      const combined = `${demoSummaryForIndex(index, eventType)} ${frLabel}`;
      matched =
        combined.toLowerCase().includes(needle) ||
        normalizeSearchText(combined).includes(normalizedNeedle);
    }
    if (!matched) continue;
    if (total % pageSize === 0) starts.push(index);
    total++;
  }

  const lastOffset = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);
  const pageOffset = Math.min(lastOffset, Math.floor(requestedOffset / pageSize) * pageSize);
  const start = starts[pageOffset / pageSize] ?? sourceCount;
  const items: TimelineEventItem[] = [];
  let index = start;
  while (items.length < pageSize && index < sourceCount) {
    const typeIdx = index % typeCount;
    let matched = typeMatch[typeIdx] ?? false;
    if (!matched && !canOnlyMatchType) {
      const eventType = DEMO_EVENT_TYPES[typeIdx] ?? "InvocationAdmitted";
      const frLabel = eventLabel.get(eventType) ?? eventType;
      const combined = `${demoSummaryForIndex(index, eventType)} ${frLabel}`;
      matched =
        combined.toLowerCase().includes(needle) ||
        normalizeSearchText(combined).includes(normalizedNeedle);
    }
    if (matched) {
      const single = buildEventPage(index, 1, "", sourceCount).items[0];
      if (single) items.push(single);
    }
    index++;
  }
  const cursorSequence = items[items.length - 1]?.envelope.sequence ?? 0;
  return {
    totalEvents: total,
    pageOffset,
    lastOffset,
    page: {
      items,
      offset: start,
      limit: pageSize,
      totalCount: sourceCount,
      laggingCount: 0,
      cursor: {
        stream_id: "00000000-0000-4000-8000-000000000001",
        sequence: cursorSequence,
      },
    },
  };
}

function computeDuplicateCompactLabels(items: readonly TimelineEventItem[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = eventLabel.get(item.envelope.event_type) ?? sharedEventLabel(item);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [name, count] of counts.entries()) {
    if (count > 1) {
      duplicates.add(name);
    }
  }
  return duplicates;
}

function buildRowAccessibleLabel(
  item: TimelineEventItem,
  compact: boolean,
  isImplicitInspectTarget: boolean,
): string {
  const name = compact
    ? (eventLabel.get(item.envelope.event_type) ?? sharedEventLabel(item))
    : humanEventCaption(item);
  const sev = severityAccessibleLabel(item.severity);
  const precise = formatPreciseEventTime(item.envelope.occurred_at);
  const parts = [
    name,
    t("ui.components.TimelinePanel.sequence_p0_2ed0d6", { p0: String(item.envelope.sequence) }),
    `niveau ${sev}`,
    precise ? t("ui.components.TimelinePanel.a_p0_b5f4dc", { p0: precise }) : null,
    isImplicitInspectTarget
      ? t("ui.components.TimelinePanel.cible_d_inspection_par_defau_6b0693")
      : null,
  ].filter(Boolean);
  return parts.join(", ");
}

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function humanEventCaption(item: TimelineEventItem): string {
  const { event_type: eventType, sequence } = item.envelope;
  const translated = eventLabel.get(eventType) ?? sharedEventLabel(item);
  const rawSummary = item.summary.trim();
  const normalizedSummary = rawSummary.replace(/^#\d+\s+/, "");
  const isRawTechnicalFallback =
    normalizedSummary === "" ||
    normalizedSummary === eventType ||
    normalizedSummary.startsWith(`${eventType} (`) ||
    normalizedSummary.startsWith(`${eventType}:`) ||
    normalizedSummary.startsWith(`${eventType} —`) ||
    normalizedSummary.startsWith(`${eventType} -`);
  if (!isRawTechnicalFallback) {
    return rawSummary;
  }
  const suffixDetail = (() => {
    for (const sep of [`${eventType} — `, `${eventType} - `, `${eventType}: `]) {
      if (normalizedSummary.startsWith(sep)) {
        const rest = normalizedSummary.slice(sep.length).trim();
        if (rest && !UUID_ONLY_RE.test(rest) && rest !== item.envelope.aggregate_id) {
          return rest;
        }
      }
    }
    const payload = item.envelope.payload;
    const rawDetail =
      typeof payload.detail === "string"
        ? payload.detail.trim()
        : typeof payload.message === "string"
          ? payload.message.trim()
          : "";
    if (rawDetail && !UUID_ONLY_RE.test(rawDetail) && rawDetail !== item.envelope.aggregate_id) {
      return rawDetail;
    }
    return null;
  })();
  const detail = eventDescription(item) ?? suffixDetail;
  const label = translated !== "Événement du projet" ? translated : (detail ?? translated);
  const full =
    detail && translated !== "Événement du projet" && detail !== label
      ? `${label} · ${detail}`
      : label;
  return rawSummary.startsWith("#") ? `#${String(sequence)} ${full}` : full;
}

function TimelineEventCaption({
  item,
  compact,
  disambiguate = false,
  isImplicitInspectTarget = false,
}: {
  item: TimelineEventItem;
  compact: boolean;
  disambiguate?: boolean;
  isImplicitInspectTarget?: boolean;
}) {
  useI18n();
  const { event_type: eventType, occurred_at: date, sequence } = item.envelope;
  const badgeClass =
    item.severity === "danger"
      ? "badge-danger"
      : item.severity === "attention"
        ? "badge-attention"
        : "";
  const sevLabel = severityLabel(item.severity);
  const sevSymbol = severitySymbol(item.severity);
  if (!compact) {
    return (
      <>
        <span className="workflow-timeline-caption">{humanEventCaption(item)}</span>
        <span
          className={`badge ${badgeClass}`}
          data-severity={item.severity}
          data-testid="timeline-severity-indicator"
        >
          {sevSymbol} {sevLabel}
        </span>
        {isImplicitInspectTarget ? (
          <span className="badge" data-testid="timeline-implicit-target-badge">
            {t("ui.components.TimelinePanel.cible_d_inspection_e2c87c")}{" "}
          </span>
        ) : null}
        <span className={`badge ${badgeClass}`} data-testid="timeline-badge-item-l387">
          {formatEnumLabel(item.envelope.sensitivity)}
        </span>
      </>
    );
  }
  const timestamp = Date.parse(date);
  const elapsedMinutes = Math.round((timestamp - Date.now()) / 60_000);
  const precise = formatPreciseEventTime(date);
  const when = Number.isFinite(timestamp)
    ? disambiguate && precise
      ? precise
      : Math.abs(elapsedMinutes) < 60
        ? relativeTime.format(elapsedMinutes, "minute")
        : Math.abs(elapsedMinutes) < 24 * 60
          ? relativeTime.format(Math.round(elapsedMinutes / 60), "hour")
          : eventDate.format(timestamp)
    : null;
  const name = eventLabel.get(eventType) ?? sharedEventLabel(item);
  return (
    <>
      <span className="workflow-timeline-caption" title={`${name} · #${String(sequence)}`}>
        <span aria-hidden="true" className="workflow-event-dot" data-severity={item.severity} />
        <span>{name}</span>
        {disambiguate ? <span className="mono"> #{String(sequence)}</span> : null}
      </span>
      <span
        className={`badge ${badgeClass}`}
        data-severity={item.severity}
        data-testid="timeline-severity-indicator"
      >
        {sevSymbol} {sevLabel}
      </span>
      {isImplicitInspectTarget ? (
        <span className="badge" data-testid="timeline-implicit-target-badge">
          {t("ui.components.TimelinePanel.cible_d_inspection_e2c87c")}{" "}
        </span>
      ) : null}
      {when ? (
        <time
          className="workflow-timeline-time"
          title={Number.isFinite(timestamp) ? eventDate.format(timestamp) : undefined}
          dateTime={date}
        >
          {when}
        </time>
      ) : null}
    </>
  );
}

function DemoTimelinePanel({
  compact,
  totalEvents: sourceCount,
  pageSize: requestedSize,
  laggingCount,
  selectedEventId,
  onSelectEvent,
}: {
  compact: boolean;
  totalEvents: number;
  pageSize: number;
  laggingCount: number | null;
  selectedEventId: string | null;
  onSelectEvent: (item: TimelineEventItem) => void;
}) {
  useI18n();
  const titleId = useId();
  const [requestedOffset, setPageOffset] = useState(0);
  const [filterInput, setFilterInput] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  const [committedFilter, setCommittedFilter] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  useUrlSearchParamSync({ timelineFilter: committedFilter.trim() || null });
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const nextFilter = readUrlSearchParam("timelineFilter") ?? "";
      setFilterInput(nextFilter);
      setCommittedFilter(nextFilter);
      setPageOffset(0);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);
  const [isComposing, setIsComposing] = useState(false);
  const [manualSelection, setManualSelection] = useState<{
    propAtClick: string | null;
    eventId: string;
  } | null>(null);
  const effectiveSelectedEventId =
    manualSelection !== null && manualSelection.propAtClick === selectedEventId
      ? manualSelection.eventId
      : selectedEventId;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const pageSize = Math.min(200, Math.max(1, requestedSize));
  const { totalEvents, pageOffset, lastOffset, page } = useMemo(
    () => computeDemoFilteredPage(committedFilter, sourceCount, pageSize, requestedOffset),
    [committedFilter, sourceCount, pageSize, requestedOffset],
  );
  const duplicateCompactLabels = useMemo(
    () => (compact ? computeDuplicateCompactLabels(page.items) : new Set<string>()),
    [compact, page.items],
  );

  const virtualizer = useVirtualizer({
    count: page.items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 38,
    getItemKey: (index) => page.items[index]?.envelope.event_id ?? index,
    measureElement: (element, entry) =>
      entry?.borderBoxSize[0]?.blockSize || element.getBoundingClientRect().height || 38,
    overscan: 10,
    initialRect: { width: 640, height: 300 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) {
        cb({ width: 640, height: 300 });
        return () => {};
      }
      const update = (): void => {
        const rect = el.getBoundingClientRect();
        cb(
          rect.height > 0
            ? { width: rect.width, height: rect.height }
            : { width: 640, height: 300 },
        );
      };
      update();
      const observer = new ResizeObserver(update);
      observer.observe(el);
      return () => {
        observer.disconnect();
      };
    },
  });

  const canPrev = pageOffset > 0;
  const canNext = pageOffset + pageSize < totalEvents;

  return (
    <section
      className={
        compact ? "panel-card workflow-timeline readable-timeline" : "panel-card readable-timeline"
      }
      aria-labelledby={titleId}
    >
      <div className="panel-header">
        <div>
          <h2 id={titleId} className="panel-title">
            {compact
              ? t("ui.components.TimelinePanel.journal_du_projet_ba205c")
              : t("ui.components.TimelinePanel.journal_d_activite_p0_total__ef1719", {
                  p0: formatLocalizedNumber(totalEvents),
                  p1: String(page.items.length),
                })}
          </h2>
          <div className="header-meta panel-meta-offset">
            {compact ? (
              <details className="ovpt-disclosure workflow-timeline-details">
                <summary data-testid="timeline-disclosure-etat-du-journal">
                  {t("ui.components.TimelinePanel.etat_du_journal_b37082")}
                </summary>
                <span className="badge mono" data-testid="timeline-badge-curseur-sequence">
                  {t("ui.components.TimelinePanel.curseur_sequence_21dbe4")} {page.cursor.sequence}
                </span>
                <span className="badge" data-testid="timeline-badge-fenetre">
                  {t("ui.components.TimelinePanel.fenetre_8def68")}{" "}
                  {totalEvents ? pageOffset + 1 : 0}..
                  {Math.min(totalEvents, pageOffset + pageSize)}
                </span>
                <span className="badge" data-testid="timeline-badge-retard-simule-p0-en-attente">
                  {laggingCount !== null && laggingCount > 0
                    ? t("ui.components.TimelinePanel.retard_simule_p0_en_attente_8e9d9f", {
                        p0: String(laggingCount),
                      })
                    : t("ui.components.TimelinePanel.retard_simule_aucun_evenemen_5a6911")}
                </span>
              </details>
            ) : (
              <>
                <span className="badge mono" data-testid="timeline-badge-curseur-sequence-2">
                  {t("ui.components.TimelinePanel.curseur_sequence_21dbe4")} {page.cursor.sequence}
                </span>
                <span className="badge" data-testid="timeline-badge-fenetre-2">
                  {t("ui.components.TimelinePanel.fenetre_8def68")}{" "}
                  {totalEvents ? pageOffset + 1 : 0}..
                  {Math.min(totalEvents, pageOffset + pageSize)}
                </span>
              </>
            )}
            {laggingCount !== null && laggingCount > 0 ? (
              <span
                className="badge badge-attention"
                role="status"
                data-testid="timeline-demo-stream-status"
              >
                {compact
                  ? t("ui.components.TimelinePanel.demonstration_flux_retarde_b0dcd0")
                  : t("ui.components.TimelinePanel.flux_simule_retarde_p0_en_at_f228a0", {
                      p0: String(laggingCount),
                    })}
              </span>
            ) : (
              <span className="badge badge-success" data-testid="timeline-demo-stream-status">
                {compact
                  ? t("ui.components.TimelinePanel.demonstration_flux_simule_a__50aeff")
                  : t("ui.components.TimelinePanel.flux_simule_a_jour_b805b3")}
              </span>
            )}
          </div>
        </div>

        <div className="header-meta">
          <SearchField
            aria-label={t("ui.components.TimelinePanel.filtrer_les_evenements_du_jo_1e68fb")}
            value={filterInput}
            onChange={(nextValue) => {
              setFilterInput(nextValue);
              if (!isComposing) {
                setCommittedFilter(nextValue);
                setPageOffset(0);
              }
            }}
            data-testid="timeline-input-filtrer-les-evenements-du-jo"
          >
            <Label className="filter-label">
              {t("ui.components.TimelinePanel.filtrer_a7a02e")}
            </Label>
            <Input
              className="control-input"
              placeholder={t("ui.components.TimelinePanel.type_lot_sequence_7c59c7")}
              data-testid="timeline-filter-input"
              onCompositionStart={() => {
                setIsComposing(true);
              }}
              onCompositionEnd={(event) => {
                setIsComposing(false);
                setCommittedFilter(event.currentTarget.value);
                setPageOffset(0);
              }}
            />
          </SearchField>
          {filterInput.length > 0 ? (
            <Button
              className="control-button"
              onPress={() => {
                setFilterInput("");
                setCommittedFilter("");
                setPageOffset(0);
              }}
              data-testid="timeline-btn-effacer"
            >
              {t("ui.components.AgentTreePanel.effacer_fe23de")}{" "}
            </Button>
          ) : null}
        </div>
      </div>

      {page.items.length === 0 ? (
        <div role="status" data-testid="timeline-empty">
          <EmptyState
            compact
            icon={<ScrollText size={18} strokeWidth={1.75} />}
            title={
              committedFilter.trim().length > 0
                ? t("ui.components.TimelinePanel.aucun_evenement_ne_correspon_b7b95e", {
                    p0: committedFilter.trim(),
                  })
                : t("ui.components.TimelinePanel.aucun_evenement_enregistre_p_731fc1")
            }
            description={
              committedFilter.trim().length > 0
                ? t("ui.components.TimelinePanel.essayez_un_autre_mot_cle_ou__7cbbe6")
                : t("ui.components.TimelinePanel.les_actions_et_executions_du_e317d8")
            }
            {...(committedFilter.trim().length > 0
              ? {
                  action: (
                    <Button
                      className="control-button"
                      onPress={() => {
                        setFilterInput("");
                        setCommittedFilter("");
                        setPageOffset(0);
                      }}
                      data-testid="timeline-btn-effacer-le-filtre"
                    >
                      {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                    </Button>
                  ),
                }
              : {})}
            testId="timeline-empty-aucun-evenement-ne-correspon"
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          className="virtual-scroll"
          role="list"
          aria-label={t("ui.components.TimelinePanel.journal_d_evenements_pagine_f97b84")}
          data-testid="timeline-scroll"
        >
          <div
            style={{
              height: `${String(virtualizer.getTotalSize())}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = page.items[virtualRow.index];
              if (!item) {
                return null;
              }
              const isSelected = item.envelope.event_id === effectiveSelectedEventId;
              const compactLabel =
                eventLabel.get(item.envelope.event_type) ?? sharedEventLabel(item);
              const disambiguate = compact && duplicateCompactLabels.has(compactLabel);
              return (
                <div
                  key={item.envelope.event_id}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  role="listitem"
                  className="virtual-row-slot"
                  style={{
                    transform: `translateY(${String(virtualRow.start)}px)`,
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    aria-label={buildRowAccessibleLabel(item, compact, false)}
                    data-selected={isSelected}
                    data-testid={`event-row-${String(item.envelope.sequence)}`}
                    className="virtual-row timeline-measured-row"
                    onClick={() => {
                      setManualSelection({
                        propAtClick: selectedEventId,
                        eventId: item.envelope.event_id,
                      });
                      onSelectEvent(item);
                    }}
                  >
                    <TimelineEventCaption
                      item={item}
                      compact={compact}
                      disambiguate={disambiguate}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="timeline-pagination">
        <div className="timeline-pagination-actions">
          <Button
            className="control-button"
            isDisabled={!canPrev}
            onPress={() => {
              setPageOffset(Math.max(0, pageOffset - pageSize));
            }}
            data-testid="timeline-btn-page-precedente"
          >
            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={!canNext}
            onPress={() => {
              setPageOffset(Math.min(lastOffset, pageOffset + pageSize));
            }}
            data-testid="timeline-btn-page-suivante"
          >
            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
          </Button>
          <Button
            className="control-button"
            onPress={() => {
              setPageOffset(lastOffset);
            }}
            data-testid="timeline-btn-fin"
          >
            {t("ui.components.TimelinePanel.fin_968079")}
            {formatLocalizedNumber(totalEvents).replace(/[\u202f\u00a0]/g, " ")})
          </Button>
        </div>
        {compact ? null : (
          <span className="mono">
            {t("ui.components.TimelinePanel.cache_borne_20365b")} {page.items.length} / {pageSize}{" "}
            {t("ui.components.TimelinePanel.max_par_page_57b221")}{" "}
          </span>
        )}
      </div>
    </section>
  );
}

type TimelinePage = { cursor: string | null; beforeSequence: number | undefined };

function ConnectedTimelinePanel({
  compact,
  transport,
  enabled,
  connectionStatus,
  projectId,
  pageSize,
  laggingCount,
  selectedEventId,
  onSelectEvent,
  refreshSignal,
}: {
  compact: boolean;
  transport: TransportAdapter | undefined;
  enabled: boolean;
  connectionStatus: ConnectionStatusLabel;
  projectId: string | null;
  pageSize: number;
  laggingCount: number | null;
  selectedEventId: string | null;
  onSelectEvent: (item: TimelineEventItem) => void;
  refreshSignal: number;
}) {
  useI18n();
  const titleId = useId();
  const [attempt, setAttempt] = useState(0);
  const [filterInput, setFilterInput] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  const [committedFilter, setCommittedFilter] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  const committedFilterRef = useRef(committedFilter);
  committedFilterRef.current = committedFilter;
  const [inspectedEventId, setInspectedEventId] = useState<string | null>(() =>
    readUrlSearchParam("timelineEvent"),
  );
  useUrlSearchParamSync({
    timelineFilter: committedFilter.trim() || null,
    timelineEvent: inspectedEventId,
  });
  const [isComposing, setIsComposing] = useState(false);
  const [manualSelection, setManualSelection] = useState<{
    propAtClick: string | null;
    eventId: string;
  } | null>(null);
  const effectiveSelectedEventId =
    manualSelection !== null && manualSelection.propAtClick === selectedEventId
      ? manualSelection.eventId
      : selectedEventId;
  const [activeCursor, setActiveCursor] = useState<TimelinePage | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<TimelinePage | null>>([]);
  const [liveState, setLiveState] = useState<{
    key: string;
    events: TimelineEventItem[];
    watermark: EventCursor | null;
    streamStatus: "connecting" | "live" | "disconnected" | "unavailable";
    disconnectReason: string | null;
  }>(() => ({
    key: "",
    events: [],
    watermark: null,
    streamStatus: "connecting",
    disconnectReason: null,
  }));
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const [inspectedItem, setInspectedItem] = useState<TimelineEventItem | null>(null);
  const [readRevision, setReadRevision] = useState(0);

  // AUI-1077: debounce free-text filter changes to avoid per-keystroke SearchEvents floods
  useEffect(() => {
    if (isComposing || filterInput === committedFilter) return;
    const timer = window.setTimeout(() => {
      setCommittedFilter(filterInput);
      setActiveCursor(null);
      setCursorHistory([]);
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [committedFilter, filterInput, isComposing]);

  // AUI-1081: restore/close inspected event on Browser Back/Forward (popstate)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const nextEventId = readUrlSearchParam("timelineEvent");
      setInspectedEventId(nextEventId);
      setInspectedItem(null);
      const nextFilter = readUrlSearchParam("timelineFilter") ?? "";
      if (nextFilter.trim() !== committedFilterRef.current.trim()) {
        setActiveCursor(null);
        setCursorHistory([]);
      }
      setFilterInput(nextFilter);
      setCommittedFilter(nextFilter);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);
  const effectiveAttempt = attempt + refreshSignal;
  const shouldRead = Boolean(transport && enabled && connectionStatus === "connected");
  const streamKey = `${projectId ?? "all"}:${String(effectiveAttempt)}`;

  const activityReq = useMemo<GuiQueryInput | null>(
    () => (shouldRead ? { project_id: projectId, payload: { limit: pageSize } } : null),
    [pageSize, projectId, shouldRead],
  );
  const searchReq = useMemo<GuiQueryInput | null>(() => {
    if (!shouldRead) {
      return null;
    }
    const payload: Record<string, unknown> = { page_size: pageSize };
    if (committedFilter.trim().length > 0) {
      payload.query = committedFilter.trim();
    }
    if (activeCursor !== null) {
      if (activeCursor.cursor !== null) {
        payload.opaque_cursor = activeCursor.cursor;
      }
      if (activeCursor.beforeSequence !== undefined) {
        payload.before_sequence = activeCursor.beforeSequence;
      }
    }
    return { project_id: projectId, payload };
  }, [activeCursor, committedFilter, pageSize, projectId, shouldRead]);

  const dummyTransport = useMemo<TransportAdapter>(
    () =>
      transport ?? {
        executeQuery: () => Promise.reject(new Error("Transport IPC absent")),
        submitCommand: () => Promise.reject(new Error("Transport IPC absent")),
        subscribeEvents: () => Promise.reject(new Error("Transport IPC absent")),
        renderMarkdownAst: () => Promise.reject(new Error("Transport IPC absent")),
        listExposedOperations: () => Promise.resolve([]),
      },
    [transport],
  );

  const activityRead = useIpcRead(
    dummyTransport,
    "GetActivitySnapshot",
    activityReq,
    decodeActivitySnapshot,
    effectiveAttempt + readRevision,
  );
  const searchRead = useIpcRead(
    dummyTransport,
    "SearchEvents",
    searchReq,
    decodeSearchEventsPage,
    effectiveAttempt + readRevision,
  );

  useEffect(() => {
    if (!shouldRead || !transport) {
      return;
    }
    let cancelled = false;
    let subscription: StreamSubscription | null = null;
    let lastCursor: EventCursor | null = null;
    void transport
      .subscribeEvents(
        { project_id: projectId, aggregate_id: null, batch_limit: Math.min(200, pageSize) },
        (notification) => {
          if (cancelled) {
            return;
          }
          if (notification.kind === "snapshot_loaded") {
            const resumes =
              !notification.resync_reason &&
              lastCursor?.stream_id === notification.watermark.stream_id &&
              lastCursor.sequence <= notification.watermark.sequence;
            if (!resumes && (lastCursor !== null || notification.resync_reason)) {
              // Refresh the page independently, without opening another subscription.
              setActiveCursor(null);
              setCursorHistory([]);
              setInspectedItem(null);
              setInspectedEventId(null);
              setReadRevision((revision) => revision + 1);
            }
            lastCursor = notification.watermark;
            setLiveState((prev) => ({
              key: streamKey,
              events: prev.key === streamKey && resumes ? prev.events : [],
              watermark: notification.watermark,
              streamStatus: "live",
              disconnectReason: notification.resync_reason,
            }));
          } else if (notification.kind === "events") {
            lastCursor = notification.cursor;
            const incoming = notification.events.flatMap((ev) => {
              const item = eventEnvelopeToTimelineItem(ev);
              return item ? [item] : [];
            });
            setLiveState((prev) => {
              const base = prev.key === streamKey ? prev.events : [];
              const seen = new Set(base.map((item) => item.envelope.event_id));
              const uniqueIncoming: TimelineEventItem[] = [];
              for (const item of incoming) {
                if (seen.has(item.envelope.event_id)) continue;
                seen.add(item.envelope.event_id);
                uniqueIncoming.push(item);
              }
              const merged = [...uniqueIncoming, ...base].sort(
                (a, b) => b.envelope.sequence - a.envelope.sequence,
              );
              return {
                key: streamKey,
                events: merged.slice(0, pageSize),
                watermark: notification.cursor,
                streamStatus: "live",
                disconnectReason: null,
              };
            });
          } else {
            setLiveState((prev) => ({
              key: streamKey,
              events: prev.key === streamKey ? prev.events : [],
              watermark: prev.key === streamKey ? prev.watermark : null,
              streamStatus: "disconnected",
              disconnectReason: notification.reason,
            }));
          }
        },
      )
      .then((sub) => {
        if (cancelled) {
          sub.close();
          return;
        }
        subscription = sub;
        lastCursor ??= sub.cursor;
        setLiveState((prev) => ({
          key: streamKey,
          events: prev.key === streamKey ? prev.events : [],
          watermark: prev.key === streamKey ? (prev.watermark ?? sub.cursor) : sub.cursor,
          streamStatus:
            prev.key === streamKey && prev.streamStatus === "disconnected"
              ? "disconnected"
              : "live",
          disconnectReason: prev.key === streamKey ? prev.disconnectReason : null,
        }));
      })
      .catch(() => {
        if (!cancelled) {
          setLiveState((prev) => ({
            key: streamKey,
            events: prev.key === streamKey ? prev.events : [],
            watermark: prev.key === streamKey ? prev.watermark : null,
            streamStatus: "unavailable",
            disconnectReason: null,
          }));
        }
      });

    return () => {
      cancelled = true;
      subscription?.close();
    };
  }, [pageSize, projectId, shouldRead, streamKey, transport]);

  const activeLiveEvents = useMemo(
    () => (liveState.key === streamKey ? liveState.events : []),
    [liveState, streamKey],
  );
  const activeWatermark = liveState.key === streamKey ? liveState.watermark : null;
  const activeStreamStatus = liveState.key === streamKey ? liveState.streamStatus : "connecting";
  const activeDisconnectReason = liveState.key === streamKey ? liveState.disconnectReason : null;

  const {
    items,
    nextCursor,
    isLoading,
    isRefreshing,
    hasError,
    degradedRecent,
    liveArrivalsCount,
    pageItemCount,
  } = useMemo(() => {
    if (!shouldRead) {
      return {
        items: [],
        nextCursor: null as string | null,
        isLoading: false,
        isRefreshing: false,
        hasError: false,
        degradedRecent: false,
        liveArrivalsCount: 0,
        pageItemCount: 0,
      };
    }
    const needle = committedFilter.trim().toLowerCase();
    // Match the fields searched by SearchEvents. JSON number spelling and integer
    // property order may differ after decoding in JavaScript.
    const matchesNeedle = (item: TimelineEventItem): boolean =>
      !needle ||
      [item.envelope.event_type, item.envelope.actor_ref, JSON.stringify(item.envelope.payload)]
        .join(" ")
        .toLowerCase()
        .includes(needle);

    // A late reply can already cover the live arrivals.
    const mergeFirstPage = (
      page: TimelineEventItem[],
    ): { merged: TimelineEventItem[]; liveAdded: number } => {
      const first = page[0]?.envelope;
      const newer = activeLiveEvents.filter(
        (live) =>
          matchesNeedle(live) &&
          (!first ||
            live.envelope.stream_id !== first.stream_id ||
            live.envelope.sequence > first.sequence) &&
          !page.some((item) => item.envelope.event_id === live.envelope.event_id),
      );
      return { merged: [...newer, ...page], liveAdded: newer.length };
    };
    if (searchRead.state === "ready") {
      const serverItems = searchRead.data.items;
      if (activeCursor === null) {
        const { merged, liveAdded } = mergeFirstPage(serverItems);
        return {
          items: merged,
          nextCursor: searchRead.data.nextCursor,
          isLoading: false,
          isRefreshing: false,
          hasError: false,
          degradedRecent: false,
          liveArrivalsCount: liveAdded,
          pageItemCount: serverItems.length,
        };
      }
      return {
        items: serverItems,
        nextCursor: searchRead.data.nextCursor,
        isLoading: false,
        isRefreshing: false,
        hasError: false,
        degradedRecent: false,
        liveArrivalsCount: 0,
        pageItemCount: serverItems.length,
      };
    }

    // AUI-1077 / AUI-4558: keep previous results visible while a new search query is in flight,
    // but never expose the stale nextCursor from the previous filter before confirmation.
    if (searchRead.state === "loading" && searchRead.previousData) {
      const prevItems = searchRead.previousData.items;
      const mergedResult = activeCursor === null ? mergeFirstPage(prevItems) : null;
      return {
        items: mergedResult ? mergedResult.merged : prevItems,
        nextCursor: null as string | null,
        isLoading: false,
        isRefreshing: true,
        hasError: false,
        degradedRecent: false,
        liveArrivalsCount: mergedResult ? mergedResult.liveAdded : 0,
        pageItemCount: prevItems.length,
      };
    }

    const useRecent = activeCursor === null && needle === "";
    if (useRecent && activityRead.state === "ready") {
      // Le résumé est parfois chronologique. Comme SearchEvents, inspecter d’abord la dernière séquence.
      const newest = [...activityRead.data.recentEvents].sort(
        (a, b) => b.envelope.sequence - a.envelope.sequence,
      );
      const { merged, liveAdded } = mergeFirstPage(newest);
      return {
        items: merged,
        nextCursor: null as string | null,
        isLoading: false,
        isRefreshing: searchRead.state === "loading",
        hasError: false,
        degradedRecent: searchRead.state === "error",
        liveArrivalsCount: liveAdded,
        pageItemCount: activityRead.data.recentEvents.length,
      };
    }

    if (searchRead.state === "error" && (!useRecent || activityRead.state === "error")) {
      return {
        items: [],
        nextCursor: null as string | null,
        isLoading: false,
        isRefreshing: false,
        hasError: true,
        degradedRecent: false,
        liveArrivalsCount: 0,
        pageItemCount: 0,
      };
    }

    return {
      items: [],
      nextCursor: null as string | null,
      isLoading: true,
      isRefreshing: false,
      hasError: false,
      degradedRecent: false,
      liveArrivalsCount: 0,
      pageItemCount: 0,
    };
  }, [activeCursor, activeLiveEvents, activityRead, committedFilter, searchRead, shouldRead]);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 38,
    getItemKey: (index) => items[index]?.envelope.event_id ?? index,
    measureElement: (element, entry) =>
      entry?.borderBoxSize[0]?.blockSize || element.getBoundingClientRect().height || 38,
    overscan: 10,
    initialRect: { width: 640, height: 300 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) {
        cb({ width: 640, height: 300 });
        return () => {};
      }
      const update = (): void => {
        const rect = el.getBoundingClientRect();
        cb(
          rect.height > 0
            ? { width: rect.width, height: rect.height }
            : { width: 640, height: 300 },
        );
      };
      update();
      const observer = new ResizeObserver(update);
      observer.observe(el);
      return () => {
        observer.disconnect();
      };
    },
  });

  const handleRetry = useCallback(() => {
    if (filterInput !== committedFilter) {
      setCommittedFilter(filterInput);
      setActiveCursor(null);
      setCursorHistory([]);
    }
    setAttempt((n) => n + 1);
  }, [committedFilter, filterInput]);

  const activeInspectableItem = useMemo(
    () =>
      effectiveSelectedEventId === null
        ? (items[0] ?? null)
        : (items.find((entry) => entry.envelope.event_id === effectiveSelectedEventId) ?? null),
    [effectiveSelectedEventId, items],
  );
  const isImplicitInspectDefault =
    effectiveSelectedEventId === null && activeInspectableItem !== null;
  const duplicateCompactLabels = useMemo(
    () => (compact ? computeDuplicateCompactLabels(items) : new Set<string>()),
    [compact, items],
  );

  const localInspectedMatch = useMemo(
    () =>
      inspectedEventId
        ? (items.find((entry) => entry.envelope.event_id === inspectedEventId) ?? null)
        : null,
    [inspectedEventId, items],
  );

  // AUI-1081 : lecture ciblée SearchEvents lorsqu’un lien direct ?timelineEvent= vise un événement hors page chargée
  const directEventReq = useMemo<GuiQueryInput | null>(
    () =>
      shouldRead &&
      inspectedEventId !== null &&
      inspectedEventId.trim().length > 0 &&
      inspectedItem?.envelope.event_id !== inspectedEventId &&
      localInspectedMatch === null &&
      !isLoading
        ? {
            project_id: projectId,
            payload: { query: inspectedEventId.trim(), page_size: 20 },
          }
        : null,
    [
      inspectedEventId,
      inspectedItem?.envelope.event_id,
      isLoading,
      localInspectedMatch,
      projectId,
      shouldRead,
    ],
  );
  const directEventRead = useIpcRead(
    dummyTransport,
    "SearchEvents",
    directEventReq,
    decodeSearchEventsPage,
    effectiveAttempt + readRevision,
  );
  const remoteInspectedMatch = useMemo(() => {
    if (!directEventReq || directEventRead.state !== "ready" || !inspectedEventId) {
      return null;
    }
    return (
      directEventRead.data.items.find((entry) => entry.envelope.event_id === inspectedEventId) ??
      null
    );
  }, [directEventRead, directEventReq, inspectedEventId]);

  const resolvedInspectedItem = useMemo(
    () =>
      (inspectedItem && inspectedItem.envelope.event_id === inspectedEventId
        ? inspectedItem
        : null) ??
      localInspectedMatch ??
      remoteInspectedMatch,
    [inspectedEventId, inspectedItem, localInspectedMatch, remoteInspectedMatch],
  );

  const openInspector = useCallback((item: TimelineEventItem) => {
    setInspectedItem(item);
    setInspectedEventId(item.envelope.event_id);
    if (typeof window !== "undefined") {
      try {
        const params = new URLSearchParams(window.location.search);
        params.set("timelineEvent", item.envelope.event_id);
        const nextUrl = `${window.location.pathname}?${params.toString()}`;
        if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
          window.history.pushState(window.history.state, "", nextUrl);
        }
      } catch {
        // Ignore sandboxed history environments
      }
    }
  }, []);

  const closeInspector = useCallback(() => {
    setInspectedItem(null);
    setInspectedEventId(null);
  }, []);

  const watermarkSeq =
    activeWatermark?.sequence ??
    (activityRead.state === "ready" ? activityRead.data.sequence : null) ??
    items.reduce((max, item) => Math.max(max, item.envelope.sequence), 0);

  const countLabel =
    nextCursor !== null
      ? t("ui.components.TimelinePanel.p0_affiches_a220d0", { p0: String(items.length) })
      : String(items.length);
  const eventCount = formatLocalizedNumber(items.length);
  const eventPlural = items.length > 1 ? "s" : "";
  const compactEventCountLabel =
    t("ui.components.HierarchyDiagram.p0_evenement_p1_14301c", {
      p0: eventCount,
      p1: eventPlural,
    }) +
    (nextCursor !== null
      ? items.length > 1
        ? t("ui.components.TimelinePanel.shownMorePlural")
        : t("ui.components.TimelinePanel.shownMoreSingular")
      : "");

  const metadata = (
    <>
      <span className="badge mono" data-testid="timeline-badge-curseur-sequence-3">
        {t("ui.components.TimelinePanel.curseur_sequence_21dbe4")}{" "}
        {connectionStatus === "connected" ? String(watermarkSeq) : "—"}
      </span>
      {activityRead.state === "ready" ? (
        <span className="badge mono" data-testid="timeline-badge-executions-terminaux-issues">
          {t("ui.components.TimelinePanel.executions_7655e3")}{" "}
          {String(activityRead.data.activeRuns)} {t("ui.components.TimelinePanel.terminaux_fcd996")}{" "}
          {String(activityRead.data.activeTerminals)}{" "}
          {t("ui.components.TimelinePanel.issues_inconnues_27e208")}{" "}
          {String(activityRead.data.unknownOutcomeActions)}
        </span>
      ) : null}
    </>
  );

  return (
    <section
      className={
        compact ? "panel-card workflow-timeline readable-timeline" : "panel-card readable-timeline"
      }
      aria-labelledby={titleId}
    >
      <div className="panel-header">
        <div>
          <h2 id={titleId} className="panel-title">
            {compact
              ? t("ui.components.TimelinePanel.journal_du_projet_ba205c")
              : t("ui.components.TimelinePanel.journal_d_activite_p0_9811ea", { p0: countLabel })}
          </h2>
          <div className="header-meta panel-meta-offset">
            {compact ? (
              <details className="ovpt-disclosure workflow-timeline-details">
                <summary data-testid="timeline-disclosure-etat-du-journal-2">
                  {t("ui.components.TimelinePanel.etat_du_journal_b37082")}
                </summary>
                <span className="badge" data-testid="timeline-badge-item-l1363">
                  {compactEventCountLabel}
                </span>
                {metadata}
              </details>
            ) : (
              metadata
            )}
            {connectionStatus === "disconnected" || activeStreamStatus === "disconnected" ? (
              <span
                className="badge badge-danger"
                role="status"
                data-testid="timeline-alert-flux-interrompu-service-deco"
              >
                {t("ui.components.TimelinePanel.flux_interrompu_147257")}{" "}
                {activeDisconnectReason
                  ? ` : ${activeDisconnectReason}`
                  : t("ui.components.TimelinePanel.service_deconnecte_583cfe")}
              </span>
            ) : connectionStatus === "connected" && activeStreamStatus === "unavailable" ? (
              <span
                className="badge badge-attention"
                role="status"
                data-testid="timeline-alert-flux-temps-reel-indisponible"
              >
                {t("ui.components.TimelinePanel.flux_temps_reel_indisponible_8cfe75")}{" "}
              </span>
            ) : laggingCount !== null && laggingCount > 0 ? (
              <span
                className="badge badge-attention"
                role="status"
                data-testid="timeline-alert-flux-retarde-en-attente"
              >
                {t("ui.components.TimelinePanel.flux_retarde_289006")} {laggingCount}{" "}
                {t("ui.components.TimelinePanel.en_attente_5fba9c")}{" "}
              </span>
            ) : connectionStatus === "connected" && activeStreamStatus === "live" ? (
              <span
                className="badge badge-success"
                data-testid="timeline-badge-flux-temps-reel-actif"
              >
                {t("ui.components.TimelinePanel.flux_temps_reel_actif_d95308")}
              </span>
            ) : connectionStatus === "connected" ? (
              <span className="badge" role="status" data-testid="timeline-alert-connexion-au-flux">
                {t("ui.components.TimelinePanel.connexion_au_flux_935ecb")}{" "}
              </span>
            ) : (
              <span className="badge" data-testid="timeline-badge-service-en-demarrage">
                {connectionStatus === "connecting"
                  ? "Connexion…"
                  : t("ui.components.TimelinePanel.service_en_demarrage_7208c4")}
              </span>
            )}
          </div>
        </div>

        <div className="header-meta">
          <SearchField
            aria-label={t("ui.components.TimelinePanel.filtrer_les_evenements_du_jo_1e68fb")}
            value={filterInput}
            onChange={(nextValue) => {
              setFilterInput(nextValue);
              if (nextValue === "" && !isComposing) {
                setCommittedFilter("");
                setActiveCursor(null);
                setCursorHistory([]);
              }
            }}
            data-testid="timeline-input-filtrer-les-evenements-du-jo-2"
          >
            <Label className="filter-label">
              {t("ui.components.TimelinePanel.filtrer_a7a02e")}
            </Label>
            <Input
              className="control-input"
              placeholder={t("ui.components.TimelinePanel.type_acteur_contenu_402fc6")}
              data-testid="timeline-filter-input"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isComposing) {
                  setCommittedFilter(filterInput);
                  setActiveCursor(null);
                  setCursorHistory([]);
                }
              }}
              onCompositionStart={() => {
                setIsComposing(true);
              }}
              onCompositionEnd={(event) => {
                setIsComposing(false);
                setCommittedFilter(event.currentTarget.value);
                setActiveCursor(null);
                setCursorHistory([]);
              }}
            />
          </SearchField>
          {filterInput.length > 0 ? (
            <Button
              className="control-button"
              onPress={() => {
                setFilterInput("");
                setCommittedFilter("");
                setActiveCursor(null);
                setCursorHistory([]);
              }}
              data-testid="timeline-btn-effacer-2"
            >
              {t("ui.components.AgentTreePanel.effacer_fe23de")}{" "}
            </Button>
          ) : null}
          {isRefreshing ? (
            <span className="badge" role="status" data-testid="timeline-refreshing">
              Actualisation…
            </span>
          ) : null}
          {shouldRead ? (
            <Button
              className="control-button"
              onPress={handleRetry}
              data-testid="timeline-btn-actualiser"
            >
              {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}{" "}
            </Button>
          ) : null}
          {activeInspectableItem ? (
            <Button
              className="control-button"
              data-testid="structured-detail-open-event"
              aria-label={t("ui.components.TimelinePanel.inspecter_l_evenement_p0_p1_aa47fe", {
                p0: String(activeInspectableItem.envelope.sequence),
                p1: isImplicitInspectDefault ? " (cible par défaut)" : "",
              })}
              onPress={() => {
                openInspector(activeInspectableItem);
              }}
            >
              {t("timeline.viewDetailBtn", { sequence: activeInspectableItem.envelope.sequence })}
            </Button>
          ) : effectiveSelectedEventId && items.length > 0 ? (
            <span
              className="space-muted"
              role="status"
              data-testid="timeline-alert-evenement-selectionne-hors-d"
            >
              {t("ui.components.TimelinePanel.evenement_selectionne_hors_d_dc58df")}{" "}
            </span>
          ) : null}
        </div>
      </div>

      {degradedRecent ? (
        <div className="space-error-box" role="status" data-testid="timeline-degraded-recent">
          <span>{t("ui.components.TimelinePanel.recherche_complete_indisponi_314167")} </span>
          <Button
            className="control-button"
            onPress={handleRetry}
            data-testid="timeline-btn-reessayer-la-recherche-compl"
          >
            {t("ui.components.TimelinePanel.reessayer_la_recherche_compl_ff97ef")}{" "}
          </Button>
        </div>
      ) : null}

      {connectionStatus === "disconnected" ? (
        <div className="space-error-box" role="alert" data-testid="timeline-disconnected">
          <span>{t("ui.components.TimelinePanel.journal_indisponible_service_045392")}</span>
        </div>
      ) : connectionStatus !== "connected" ? (
        <p className="space-empty-note" role="status" data-testid="timeline-waiting">
          {connectionStatus === "connecting"
            ? t("ui.components.TimelinePanel.connexion_au_service_en_cour_b50eeb")
            : t("ui.components.TimelinePanel.service_en_cours_de_preparat_803fb5")}
        </p>
      ) : isLoading ? (
        <Skeleton
          variant="list"
          label={t("ui.components.TimelinePanel.chargement_des_evenements_6b8d35")}
          testId="timeline-loading"
        />
      ) : hasError ? (
        <div className="space-error-box" role="alert" data-testid="timeline-error">
          <span>{t("ui.components.TimelinePanel.journal_indisponible_impossi_171c76")}</span>
          <Button
            className="control-button"
            onPress={handleRetry}
            data-testid="timeline-btn-reessayer-la-lecture"
          >
            {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div role="status" data-testid="timeline-empty">
          <EmptyState
            compact
            icon={<ScrollText size={18} strokeWidth={1.75} />}
            title={
              committedFilter.trim().length > 0
                ? t("ui.components.TimelinePanel.aucun_evenement_ne_correspon_b7b95e", {
                    p0: committedFilter.trim(),
                  })
                : t("ui.components.TimelinePanel.aucun_evenement_enregistre_p_731fc1")
            }
            description={
              committedFilter.trim().length > 0
                ? t("ui.components.TimelinePanel.essayez_un_autre_mot_cle_ou__7cbbe6")
                : t("ui.components.TimelinePanel.les_actions_et_executions_du_e317d8")
            }
            testId="timeline-empty-aucun-evenement-ne-correspon-2"
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          className={items.length <= 5 ? "virtual-scroll virtual-scroll-compact" : "virtual-scroll"}
          style={
            items.length <= 5
              ? { height: `${String(Math.max(54, virtualizer.getTotalSize() + 8))}px` }
              : undefined
          }
          role="list"
          aria-label={t("ui.components.TimelinePanel.journal_d_evenements_pagine_f97b84")}
          data-testid="timeline-scroll"
        >
          <div
            style={{
              height: `${String(virtualizer.getTotalSize())}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = items[virtualRow.index];
              if (!item) {
                return null;
              }
              const isSelected = item.envelope.event_id === effectiveSelectedEventId;
              const isImplicitTarget =
                isImplicitInspectDefault &&
                item.envelope.event_id === activeInspectableItem.envelope.event_id;
              const compactLabel =
                eventLabel.get(item.envelope.event_type) ?? sharedEventLabel(item);
              const disambiguate = compact && duplicateCompactLabels.has(compactLabel);
              return (
                <div
                  key={item.envelope.event_id}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  role="listitem"
                  className="virtual-row-slot"
                  style={{
                    transform: `translateY(${String(virtualRow.start)}px)`,
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    aria-label={buildRowAccessibleLabel(item, compact, isImplicitTarget)}
                    data-selected={isSelected}
                    data-inspect-target={isImplicitTarget ? "true" : undefined}
                    data-testid={`event-row-${String(item.envelope.sequence)}`}
                    className="virtual-row timeline-measured-row"
                    onClick={() => {
                      setManualSelection({
                        propAtClick: selectedEventId,
                        eventId: item.envelope.event_id,
                      });
                      onSelectEvent(item);
                    }}
                  >
                    <TimelineEventCaption
                      item={item}
                      compact={compact}
                      disambiguate={disambiguate}
                      isImplicitInspectTarget={isImplicitTarget}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!compact && activeInspectableItem ? (
        <div
          className="space-receipt-card space-actions space-mt-2"
          role="region"
          data-testid="timeline-inline-preview"
          aria-label={t("m321.timeline.inlinePreviewAria")}
        >
          <div>
            <strong>
              {eventLabel.get(activeInspectableItem.envelope.event_type) ??
                sharedEventLabel(activeInspectableItem)}
            </strong>{" "}
            <span className="space-muted">
              #{String(activeInspectableItem.envelope.sequence)} ·{" "}
              {humanEventCaption(activeInspectableItem)}
            </span>
          </div>
          <Button
            className="control-button"
            data-testid="timeline-inline-open-detail"
            onPress={() => {
              openInspector(activeInspectableItem);
            }}
          >
            {t("m321.timeline.openFullDetail")}
          </Button>
        </div>
      ) : null}

      <div className="timeline-pagination">
        <div className="timeline-pagination-actions">
          <Button
            className="control-button"
            isDisabled={isRefreshing || cursorHistory.length === 0}
            onPress={() => {
              if (isRefreshing) {
                return;
              }
              const prevCursor = cursorHistory[cursorHistory.length - 1] ?? null;
              setCursorHistory((hist) => hist.slice(0, -1));
              setActiveCursor(prevCursor);
            }}
            data-testid="timeline-btn-page-precedente-2"
          >
            {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={isRefreshing || nextCursor === null}
            onPress={() => {
              if (isRefreshing || nextCursor === null) {
                return;
              }
              setCursorHistory((hist) => [...hist, activeCursor]);
              // A full live window has dropped older arrivals: resume right below it.
              const oldestLive = activeLiveEvents.at(-1)?.envelope.sequence;
              if (
                activeCursor === null &&
                oldestLive !== undefined &&
                activeLiveEvents.length >= pageSize
              ) {
                setActiveCursor({ cursor: null, beforeSequence: oldestLive - 1 });
                return;
              }
              // Anchor the offset to the first server page, excluding newer live arrivals.
              const beforeSequence =
                activeCursor?.beforeSequence ??
                (searchRead.state === "ready"
                  ? searchRead.data.items[0]?.envelope.sequence
                  : undefined);
              setActiveCursor({ cursor: nextCursor, beforeSequence });
            }}
            data-testid="timeline-btn-page-suivante-2"
          >
            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
          </Button>
        </div>
        {compact ? null : (
          <span className="mono" data-testid="timeline-cache-counter">
            {liveArrivalsCount > 0
              ? t("ui.components.TimelinePanel.page_p0_p1_max_p2_nouveaute__dfa080", {
                  p0: String(pageItemCount),
                  p1: String(pageSize),
                  p2: String(liveArrivalsCount),
                  p3: liveArrivalsCount > 1 ? "s" : "",
                })
              : t("ui.components.TimelinePanel.cache_borne_p0_p1_max_par_pa_a3d9aa", {
                  p0: String(items.length),
                  p1: String(pageSize),
                })}
          </span>
        )}
      </div>
      {directEventReq && !resolvedInspectedItem && directEventRead.state === "loading" ? (
        <p className="space-muted" role="status" data-testid="timeline-event-lookup-status">
          {t("ui.components.TimelinePanel.recherche_de_l_evenement_dem_c7dc69")}{" "}
        </p>
      ) : null}
      {directEventReq &&
      !resolvedInspectedItem &&
      (directEventRead.state === "error" || directEventRead.state === "ready") ? (
        <div
          className="space-warning-box space-actions"
          role="status"
          data-testid="timeline-event-not-found"
        >
          <span>
            {t("ui.components.TimelinePanel.l_evenement_demande_b8d6a2")}
            <code className="mono">{inspectedEventId}</code>
            {t("ui.components.TimelinePanel.est_introuvable_sur_cette_pa_2edde3")}{" "}
          </span>
          <Button
            className="control-button"
            onPress={closeInspector}
            data-testid="timeline-btn-close"
          >
            {t("shell.close")}{" "}
          </Button>
        </div>
      ) : null}
      {resolvedInspectedItem ? (
        <StructuredDetailModal
          isOpen
          onClose={closeInspector}
          title={
            eventLabel.get(resolvedInspectedItem.envelope.event_type) ??
            sharedEventLabel(resolvedInspectedItem)
          }
          subtitle={humanEventCaption(resolvedInspectedItem)}
          badges={[
            {
              label:
                resolvedInspectedItem.severity === "danger"
                  ? "Critique"
                  : resolvedInspectedItem.severity === "attention"
                    ? "Attention"
                    : "Information",
              tone:
                resolvedInspectedItem.severity === "danger"
                  ? "danger"
                  : resolvedInspectedItem.severity === "attention"
                    ? "attention"
                    : "info",
            },
            {
              label: `Sensibilité : ${formatEnumLabel(resolvedInspectedItem.envelope.sensitivity)}`,
              tone: "default",
            },
          ]}
          fields={[
            { label: "Séquence", value: `#${String(resolvedInspectedItem.envelope.sequence)}` },
            {
              label: "Horodatage",
              value: null,
              timestamp: resolvedInspectedItem.envelope.occurred_at,
            },
            { label: "Résumé", value: humanEventCaption(resolvedInspectedItem) },
            {
              label: "Type d’événement",
              value:
                eventLabel.get(resolvedInspectedItem.envelope.event_type) ??
                sharedEventLabel(resolvedInspectedItem),
            },
            { label: "Type technique", value: resolvedInspectedItem.envelope.event_type },
          ]}
          rawData={resolvedInspectedItem.envelope}
        />
      ) : null}
    </section>
  );
}

export function TimelinePanel({
  transport,
  enabled = true,
  demoMode = false,
  compact = false,
  connectionStatus = "connected",
  projectId = null,
  totalEvents = 100_000,
  pageSize = 200,
  laggingCount = null,
  selectedEventId,
  onSelectEvent,
  refreshSignal = 0,
}: TimelinePanelProps) {
  useI18n();
  if (demoMode) {
    return (
      <DemoTimelinePanel
        compact={compact}
        totalEvents={totalEvents}
        pageSize={pageSize}
        laggingCount={laggingCount}
        selectedEventId={selectedEventId}
        onSelectEvent={onSelectEvent}
      />
    );
  }

  if (!enabled && connectionStatus === "connected") {
    return (
      <p role="status" data-testid="timeline-alert-lecture-du-journal-en-attent">
        {t("ui.components.TimelinePanel.lecture_du_journal_en_attent_6e83df")}
      </p>
    );
  }

  return (
    <ConnectedTimelinePanel
      compact={compact}
      transport={transport}
      enabled={enabled}
      connectionStatus={connectionStatus}
      projectId={projectId}
      pageSize={pageSize}
      laggingCount={laggingCount}
      selectedEventId={selectedEventId}
      onSelectEvent={onSelectEvent}
      refreshSignal={refreshSignal}
    />
  );
}
