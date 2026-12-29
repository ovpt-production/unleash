// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Skeleton } from "./Skeleton";
import { Button, Input, Label, SearchField } from "react-aria-components";
import { buildEventPage, demoEventWindows } from "../data/m0Fixtures";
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

const eventLabel = new Map([
  ["RunCreated", "Exécution préparée"],
  ["RunStarted", "Exécution démarrée"],
  ["RunPaused", "Exécution mise en pause"],
  ["RunResumed", "Exécution reprise"],
  ["RunCancelled", "Exécution annulée"],
  ["RunCompleted", "Exécution terminée"],
  ["WorkflowDraftCreated", "Brouillon créé"],
  ["WorkflowDraftValidated", "Brouillon vérifié"],
  ["WorkflowVersionPublished", "Version du workflow publiée"],
  ["MissionCreated", "Mission créée"],
  ["MissionAssigned", "Mission attribuée"],
  ["ProviderProfileConfigured", "Profil de modèle configuré"],
  ["ProjectCreated", "Projet créé"],
  ["ProjectRevised", "Projet mis à jour"],
  ["InvocationAdmitted", "Invocation acceptée"],
  ["ActionProposed", "Action proposée"],
  ["ActionAuthorized", "Action autorisée"],
  ["ActionDispatched", "Action exécutée"],
  ["ObservationRecorded", "Observation enregistrée"],
  ["CheckpointReached", "Point de contrôle atteint"],
  ["CheckpointCreated", "Point de contrôle créé"],
  ["IntegrationBlocked", "Intégration bloquée"],
  ["DocumentStaleDetected", "Document obsolète détecté"],
  ["OutcomeUnknown", "Issue inconnue"],
  ["ApprovalRequested", "Approbation demandée"],
  ["ApprovalResolved", "Approbation tranchée"],
]);

const DEMO_EVENT_TYPES = [
  "InvocationAdmitted",
  "ActionDispatched",
  "ObservationRecorded",
  "CheckpointReached",
  "IntegrationBlocked",
  "DocumentStaleDetected",
] as const;

const relativeTime = new Intl.RelativeTimeFormat("fr", { numeric: "auto" });
const eventDate = new Intl.DateTimeFormat("fr", { dateStyle: "medium", timeStyle: "short" });
const preciseEventTime = new Intl.DateTimeFormat("fr", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function normalizeSearchText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function severityLabel(severity: TimelineEventItem["severity"]): string {
  if (severity === "danger") return "Critique";
  if (severity === "attention") return "Attention";
  return "Info";
}

function severityAccessibleLabel(severity: TimelineEventItem["severity"]): string {
  if (severity === "danger") return "Critique";
  if (severity === "attention") return "Attention";
  return "Information";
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
    `séquence #${String(item.envelope.sequence)}`,
    `niveau ${sev}`,
    precise ? `à ${precise}` : null,
    isImplicitInspectTarget ? "cible d’inspection par défaut" : null,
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
            Cible d’inspection
          </span>
        ) : null}
        <span className={`badge ${badgeClass}`}>{formatEnumLabel(item.envelope.sensitivity)}</span>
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
          Cible d’inspection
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
  const titleId = useId();
  const [requestedOffset, setPageOffset] = useState(0);
  const [filterInput, setFilterInput] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  const [committedFilter, setCommittedFilter] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  useUrlSearchParamSync({ timelineFilter: committedFilter.trim() || null });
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
              ? "Journal du projet"
              : `Journal d’activité (${totalEvents.toLocaleString("fr-FR")} total, page de ${String(page.items.length)})`}
          </h2>
          <div className="header-meta panel-meta-offset">
            {compact ? (
              <details className="ovpt-disclosure workflow-timeline-details">
                <summary>État du journal</summary>
                <span className="badge mono">Curseur : séquence {page.cursor.sequence}</span>
                <span className="badge">
                  Fenêtre : {totalEvents ? pageOffset + 1 : 0}..
                  {Math.min(totalEvents, pageOffset + pageSize)}
                </span>
                <span className="badge">
                  {laggingCount !== null && laggingCount > 0
                    ? `Retard simulé : ${String(laggingCount)} en attente`
                    : "Retard simulé : aucun événement en attente"}
                </span>
              </details>
            ) : (
              <>
                <span className="badge mono">Curseur : séquence {page.cursor.sequence}</span>
                <span className="badge">
                  Fenêtre : {totalEvents ? pageOffset + 1 : 0}..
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
                  ? "Démonstration · flux retardé"
                  : `Flux simulé retardé : ${String(laggingCount)} en attente`}
              </span>
            ) : (
              <span className="badge badge-success" data-testid="timeline-demo-stream-status">
                {compact ? "Démonstration · flux simulé à jour" : "Flux simulé à jour"}
              </span>
            )}
          </div>
        </div>

        <div className="header-meta">
          <SearchField
            aria-label="Filtrer les événements du journal d’activité"
            value={filterInput}
            onChange={(nextValue) => {
              setFilterInput(nextValue);
              if (!isComposing) {
                setCommittedFilter(nextValue);
                setPageOffset(0);
              }
            }}
          >
            <Label className="filter-label">Filtrer</Label>
            <Input
              className="control-input"
              placeholder="Type, lot, séquence…"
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
            >
              Effacer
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
                ? `Aucun événement ne correspond au filtre « ${committedFilter.trim()} ».`
                : "Aucun événement enregistré pour le moment."
            }
            description={
              committedFilter.trim().length > 0
                ? "Essayez un autre mot-clé ou effacez le filtre."
                : "Les actions et exécutions du projet apparaîtront ici en temps réel."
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
                    >
                      Effacer le filtre
                    </Button>
                  ),
                }
              : {})}
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          className="virtual-scroll"
          role="list"
          aria-label="Journal d'événements paginé"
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
          >
            Page précédente
          </Button>
          <Button
            className="control-button"
            isDisabled={!canNext}
            onPress={() => {
              setPageOffset(Math.min(lastOffset, pageOffset + pageSize));
            }}
          >
            Page suivante
          </Button>
          <Button
            className="control-button"
            onPress={() => {
              setPageOffset(lastOffset);
            }}
          >
            Fin ({totalEvents.toLocaleString("fr-FR").replace(/[\u202f\u00a0]/g, " ")})
          </Button>
        </div>
        {compact ? null : (
          <span className="mono">
            Cache borné : {page.items.length} / {pageSize} max par page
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
  const titleId = useId();
  const [attempt, setAttempt] = useState(0);
  const [filterInput, setFilterInput] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
  const [committedFilter, setCommittedFilter] = useState<string>(
    () => readUrlSearchParam("timelineFilter") ?? "",
  );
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
              const merged = [
                ...incoming.filter((i) => !seen.has(i.envelope.event_id)),
                ...base,
              ].sort((a, b) => b.envelope.sequence - a.envelope.sequence);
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
    nextCursor !== null ? `${String(items.length)}+ affichés` : String(items.length);
  const eventCount = items.length.toLocaleString("fr-FR");
  const eventPlural = items.length > 1 ? "s" : "";
  const compactEventCountLabel =
    `${eventCount} événement${eventPlural}` +
    (nextCursor !== null ? ` affiché${eventPlural} · suite disponible` : "");

  const metadata = (
    <>
      <span className="badge mono">
        Curseur : séquence {connectionStatus === "connected" ? String(watermarkSeq) : "—"}
      </span>
      {activityRead.state === "ready" ? (
        <span className="badge mono">
          Exécutions : {String(activityRead.data.activeRuns)} · Terminaux :{" "}
          {String(activityRead.data.activeTerminals)} · Issues inconnues :{" "}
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
            {compact ? "Journal du projet" : `Journal d’activité (${countLabel})`}
          </h2>
          <div className="header-meta panel-meta-offset">
            {compact ? (
              <details className="ovpt-disclosure workflow-timeline-details">
                <summary>État du journal</summary>
                <span className="badge">{compactEventCountLabel}</span>
                {metadata}
              </details>
            ) : (
              metadata
            )}
            {connectionStatus === "disconnected" || activeStreamStatus === "disconnected" ? (
              <span className="badge badge-danger" role="status">
                Flux interrompu
                {activeDisconnectReason ? ` : ${activeDisconnectReason}` : " (service déconnecté)"}
              </span>
            ) : connectionStatus === "connected" && activeStreamStatus === "unavailable" ? (
              <span className="badge badge-attention" role="status">
                Flux temps réel indisponible
              </span>
            ) : laggingCount !== null && laggingCount > 0 ? (
              <span className="badge badge-attention" role="status">
                Flux retardé : {laggingCount} en attente
              </span>
            ) : connectionStatus === "connected" && activeStreamStatus === "live" ? (
              <span className="badge badge-success">Flux temps réel actif</span>
            ) : connectionStatus === "connected" ? (
              <span className="badge" role="status">
                Connexion au flux…
              </span>
            ) : (
              <span className="badge">
                {connectionStatus === "connecting" ? "Connexion…" : "Service en démarrage"}
              </span>
            )}
          </div>
        </div>

        <div className="header-meta">
          <SearchField
            aria-label="Filtrer les événements du journal d’activité"
            value={filterInput}
            onChange={(nextValue) => {
              setFilterInput(nextValue);
              if (nextValue === "" && !isComposing) {
                setCommittedFilter("");
                setActiveCursor(null);
                setCursorHistory([]);
              }
            }}
          >
            <Label className="filter-label">Filtrer</Label>
            <Input
              className="control-input"
              placeholder="Type, acteur, contenu…"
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
            >
              Effacer
            </Button>
          ) : null}
          {isRefreshing ? (
            <span className="badge" role="status" data-testid="timeline-refreshing">
              Actualisation…
            </span>
          ) : null}
          {shouldRead ? (
            <Button className="control-button" onPress={handleRetry}>
              Actualiser
            </Button>
          ) : null}
          {activeInspectableItem ? (
            <Button
              className="control-button"
              data-testid="structured-detail-open-event"
              aria-label={`Inspecter l’événement #${String(activeInspectableItem.envelope.sequence)}${
                isImplicitInspectDefault ? " (cible par défaut)" : ""
              }`}
              onPress={() => {
                openInspector(activeInspectableItem);
              }}
            >
              Inspecter (#{String(activeInspectableItem.envelope.sequence)})
            </Button>
          ) : effectiveSelectedEventId && items.length > 0 ? (
            <span className="space-muted" role="status">
              Événement sélectionné hors de cette page.
            </span>
          ) : null}
        </div>
      </div>

      {degradedRecent ? (
        <div className="space-error-box" role="status" data-testid="timeline-degraded-recent">
          <span>
            Recherche complète indisponible : affichage des événements récents uniquement (la
            pagination complète est temporairement indisponible).
          </span>
          <Button className="control-button" onPress={handleRetry}>
            Réessayer la recherche complète
          </Button>
        </div>
      ) : null}

      {connectionStatus === "disconnected" ? (
        <div className="space-error-box" role="alert" data-testid="timeline-disconnected">
          <span>Journal indisponible : service déconnecté.</span>
        </div>
      ) : connectionStatus !== "connected" ? (
        <p className="space-empty-note" role="status" data-testid="timeline-waiting">
          {connectionStatus === "connecting"
            ? "Connexion au service en cours pour charger les événements…"
            : "Service en cours de préparation — lecture des événements en attente."}
        </p>
      ) : isLoading ? (
        <Skeleton variant="list" label="Chargement des événements…" testId="timeline-loading" />
      ) : hasError ? (
        <div className="space-error-box" role="alert" data-testid="timeline-error">
          <span>Journal indisponible : impossible de lire les événements.</span>
          <Button className="control-button" onPress={handleRetry}>
            Réessayer la lecture
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div role="status" data-testid="timeline-empty">
          <EmptyState
            compact
            icon={<ScrollText size={18} strokeWidth={1.75} />}
            title={
              committedFilter.trim().length > 0
                ? `Aucun événement ne correspond au filtre « ${committedFilter.trim()} ».`
                : "Aucun événement enregistré pour le moment."
            }
            description={
              committedFilter.trim().length > 0
                ? "Essayez un autre mot-clé ou effacez le filtre."
                : "Les actions et exécutions du projet apparaîtront ici en temps réel."
            }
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
          aria-label="Journal d'événements paginé"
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
          >
            Page précédente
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
          >
            Page suivante
          </Button>
        </div>
        {compact ? null : (
          <span className="mono" data-testid="timeline-cache-counter">
            {liveArrivalsCount > 0
              ? `Page : ${String(pageItemCount)} / ${String(pageSize)} max · +${String(liveArrivalsCount)} nouveauté${liveArrivalsCount > 1 ? "s" : ""} en direct`
              : `Cache borné : ${String(items.length)} / ${String(pageSize)} max par page`}
          </span>
        )}
      </div>
      {directEventReq && !resolvedInspectedItem && directEventRead.state === "loading" ? (
        <p className="space-muted" role="status" data-testid="timeline-event-lookup-status">
          Recherche de l’événement demandé hors de la page courante…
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
            L’événement demandé (<code className="mono">{inspectedEventId}</code>) est introuvable
            sur cette page du journal.
          </span>
          <Button className="control-button" onPress={closeInspector}>
            Fermer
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
    return <p role="status">Lecture du journal en attente.</p>;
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
