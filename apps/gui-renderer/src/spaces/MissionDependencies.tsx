// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import type { MissionRow } from "../components/hierarchyData";
import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isValidUuid,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";

type CursorPair = {
  readonly from: string | null;
  readonly to: string | null;
};

const MAX_PEER_CONCURRENCY = 4;

type DependencyRow = {
  readonly id: string;
  readonly source: string;
  readonly destination: string;
  readonly state: string;
  readonly evidence: string | null;
  readonly resource: string | null;
};

function decodeSingleDependency(value: unknown): DependencyRow | null {
  const record = asOptionalRecord(value);
  if (!record) return null;
  const id = readOptionalString(record, "dependency_id");
  const source = readOptionalString(record, "producer_mission_id");
  const destination = readOptionalString(record, "consumer_mission_id");
  if (!id || !source || !destination) return null;
  return {
    id,
    source,
    destination,
    state: readString(record, "state", "unknown"),
    evidence: readOptionalString(record, "satisfied_evidence_id"),
    resource: readOptionalString(record, "expected_resource_ref"),
  };
}

function decodeDependencies(value: unknown) {
  const rows = decodeRecordList(value, ["items"]).flatMap((record) => {
    const decoded = decodeSingleDependency(record);
    return decoded ? [decoded] : [];
  });
  return { rows, nextCursor: readOptionalString(asRecord(value), "next_cursor") };
}

function pushDependencyHistoryParam(depId: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    if (depId) {
      params.set("missionDependency", depId);
      params.set("missionDependencies", "1");
    } else {
      params.delete("missionDependency");
    }
    const search = params.toString();
    window.history.pushState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
  } catch {
    // Environnement sans History API
  }
}

export function MissionDependencies({
  transport,
  mission,
  missions,
  allMissions,
  attempt,
  refresh,
  onSelectMission,
}: {
  transport: TransportAdapter;
  mission: MissionRow;
  missions: readonly MissionRow[];
  allMissions?: readonly MissionRow[];
  attempt: number;
  refresh: () => void;
  onSelectMission: (missionId: string) => void;
}) {
  // AUI-1040 : reprend l’ouverture et la dépendance ciblée depuis l’URL.
  const [selectedId, setSelectedId] = useState(() => readUrlSearchParam("missionDependency") ?? "");
  const [opened, setOpened] = useState(
    () =>
      Boolean(readUrlSearchParam("missionDependency")) ||
      readUrlSearchParam("missionDependencies") === "1",
  );
  // AUI-1039 & AUI-1040 : conserve l’historique des paires de curseurs et restaure les curseurs URL si présents.
  const [cursorHistory, setCursorHistory] = useState<readonly CursorPair[]>(() => {
    const initialFrom = readUrlSearchParam("missionDepFrom");
    const initialTo = readUrlSearchParam("missionDepTo");
    if (initialFrom || initialTo) {
      return [
        { from: null, to: null },
        { from: initialFrom, to: initialTo },
      ];
    }
    return [{ from: null, to: null }];
  });
  const [resolvedPeers, setResolvedPeers] = useState<
    ReadonlyMap<string, { readonly title: string; readonly state: string }>
  >(() => new Map());
  const [failedPeers, setFailedPeers] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightPeersRef = useRef<Set<string>>(new Set());

  const page = cursorHistory.length - 1;
  const currentCursors = cursorHistory[page] ?? { from: null, to: null };

  useUrlSearchParamSync({
    missionDependency: selectedId || null,
    missionDependencies: opened ? "1" : null,
    missionDepFrom: currentCursors.from,
    missionDepTo: currentCursors.to,
  });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const nextDep = readUrlSearchParam("missionDependency") ?? "";
      setSelectedId(nextDep);
      if (nextDep || readUrlSearchParam("missionDependencies") === "1") {
        setOpened(true);
      }
      const nextFrom = readUrlSearchParam("missionDepFrom");
      const nextTo = readUrlSearchParam("missionDepTo");
      if (nextFrom || nextTo) {
        setCursorHistory([
          { from: null, to: null },
          { from: nextFrom, to: nextTo },
        ]);
      } else {
        setCursorHistory([{ from: null, to: null }]);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const from = useMemo<GuiQueryInput | null>(
    () =>
      opened && (page === 0 || currentCursors.from)
        ? {
            project_id: mission.projectId,
            payload: {
              producer_mission_id: mission.id,
              page_size: 30,
              ...(currentCursors.from ? { opaque_cursor: currentCursors.from } : {}),
            },
          }
        : null,
    [currentCursors.from, mission.id, mission.projectId, opened, page],
  );
  const to = useMemo<GuiQueryInput | null>(
    () =>
      opened && (page === 0 || currentCursors.to)
        ? {
            project_id: mission.projectId,
            payload: {
              consumer_mission_id: mission.id,
              page_size: 30,
              ...(currentCursors.to ? { opaque_cursor: currentCursors.to } : {}),
            },
          }
        : null,
    [currentCursors.to, mission.id, mission.projectId, opened, page],
  );
  const outgoing = useIpcRead(transport, "ListDependencies", from, decodeDependencies, attempt);
  const incoming = useIpcRead(transport, "ListDependencies", to, decodeDependencies, attempt);
  const loading = Boolean(
    (from && outgoing.state === "loading") || (to && incoming.state === "loading"),
  );
  const failed = Boolean(
    (from && outgoing.state === "error") || (to && incoming.state === "error"),
  );
  const fromData = from && outgoing.state === "ready" ? outgoing.data : null;
  const toData = to && incoming.state === "ready" ? incoming.data : null;
  const rows = useMemo(
    () =>
      [
        ...new Map(
          [...(fromData?.rows ?? []), ...(toData?.rows ?? [])].map((row) => [row.id, row]),
        ).values(),
      ].filter((row) => row.source === mission.id || row.destination === mission.id),
    [fromData, mission.id, toData],
  );

  const knownMissions = useMemo(() => {
    const map = new Map<string, MissionRow>();
    for (const item of allMissions ?? []) {
      map.set(item.id, item);
    }
    for (const item of missions) {
      map.set(item.id, item);
    }
    map.set(mission.id, mission);
    return map;
  }, [allMissions, mission, missions]);

  const selectedInPage = rows.find((row) => row.id === selectedId) ?? null;

  // AUI-1040 : lecture ciblée GetDependency lorsqu’une dépendance sélectionnée par URL est hors page courante
  const directDepRequest = useMemo<GuiQueryInput | null>(
    () =>
      opened && selectedId.trim().length > 0 && !selectedInPage
        ? {
            project_id: mission.projectId,
            payload: { dependency_id: selectedId.trim() },
          }
        : null,
    [mission.projectId, opened, selectedId, selectedInPage],
  );
  const directDepRead = useIpcRead(
    transport,
    "GetDependency",
    directDepRequest,
    decodeSingleDependency,
    attempt,
  );
  const directSelected = useMemo(() => {
    if (!directDepRequest || directDepRead.state !== "ready" || !directDepRead.data) {
      return null;
    }
    const row = directDepRead.data;
    return row.source === mission.id || row.destination === mission.id ? row : null;
  }, [directDepRead, directDepRequest, mission.id]);

  const selected = selectedInPage ?? directSelected ?? undefined;

  // AUI-1038 / AUI-4553 / AUI-4554 : résout les missions liées absentes avec concurrence bornée,
  // mise à jour progressive et possibilité de reprise après annulation ou erreur.
  const missingPeerIds = useMemo(() => {
    const ids = new Set<string>();
    const allVisibleRows = directSelected ? [...rows, directSelected] : rows;
    for (const row of allVisibleRows) {
      for (const peerId of [row.source, row.destination]) {
        if (
          peerId !== mission.id &&
          !knownMissions.has(peerId) &&
          !resolvedPeers.has(peerId) &&
          !failedPeers.has(peerId) &&
          !inFlightPeersRef.current.has(peerId)
        ) {
          ids.add(peerId);
        }
      }
    }
    return [...ids];
  }, [directSelected, failedPeers, knownMissions, mission.id, resolvedPeers, rows]);

  useEffect(() => {
    if (!opened || missingPeerIds.length === 0) {
      return;
    }
    let cancelled = false;
    const isCancelled = (): boolean => cancelled;
    const inFlightPeers = inFlightPeersRef.current;
    const queue = [...missingPeerIds];
    const startedHere = new Set<string>();
    for (const peerId of queue) {
      inFlightPeers.add(peerId);
      startedHere.add(peerId);
    }

    const runWorker = async () => {
      while (!isCancelled() && queue.length > 0) {
        const peerId = queue.shift();
        if (!peerId) break;
        try {
          const response = await transport.executeQuery("GetMission", {
            project_id: mission.projectId,
            payload: { mission_id: peerId },
          });
          inFlightPeers.delete(peerId);
          startedHere.delete(peerId);
          if (isCancelled()) continue;
          const rec = asOptionalRecord(response.result);
          const rawTitle = rec ? readString(rec, "title", "").trim() : "";
          const title =
            rawTitle && rawTitle !== peerId && !isValidUuid(rawTitle) ? rawTitle : "Mission liée";
          const state = rec ? readString(rec, "state", "unknown") : "unknown";
          setResolvedPeers((prev) => {
            const next = new Map(prev);
            next.set(peerId, { title, state });
            return next;
          });
        } catch {
          inFlightPeers.delete(peerId);
          startedHere.delete(peerId);
          if (isCancelled()) continue;
          setFailedPeers((prev) => {
            const next = new Set(prev);
            next.add(peerId);
            return next;
          });
        }
      }
    };

    const workerCount = Math.min(MAX_PEER_CONCURRENCY, queue.length);
    for (let index = 0; index < workerCount; index += 1) {
      void runWorker();
    }

    return () => {
      cancelled = true;
      for (const peerId of startedHere) {
        inFlightPeers.delete(peerId);
      }
    };
  }, [mission.projectId, missingPeerIds, opened, transport]);

  const otherMissionId = selected
    ? selected.source === mission.id
      ? selected.destination
      : selected.source
    : null;
  function title(id: string): string {
    const known = knownMissions.get(id)?.title ?? resolvedPeers.get(id)?.title;
    if (known) return known;
    return failedPeers.has(id) ? `Mission liée (${id.slice(0, 8)})` : "Mission liée";
  }
  const otherTitle = otherMissionId ? title(otherMissionId) : null;
  const unresolvedVisibleCount = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.source !== mission.id && failedPeers.has(row.source)) ids.add(row.source);
      if (row.destination !== mission.id && failedPeers.has(row.destination))
        ids.add(row.destination);
    }
    return ids.size;
  }, [failedPeers, mission.id, rows]);

  return (
    <details
      className="orchestration-disclosure"
      open={opened}
      onToggle={(event) => {
        setOpened(event.currentTarget.open);
      }}
    >
      <summary>Dépendances de la mission</summary>
      {opened ? (
        <section className="space-stack space-mt-2" aria-label="Dépendances entre missions">
          {loading ? <p role="status">Chargement des dépendances…</p> : null}
          {failed ? (
            <div className="space-actions">
              <p role="alert">La lecture des dépendances est incomplète.</p>
              <Button className="control-button" onPress={refresh}>
                Réessayer
              </Button>
            </div>
          ) : null}
          {unresolvedVisibleCount > 0 ? (
            <div className="space-actions" data-testid="dependency-peers-error">
              <p role="status" className="space-muted">
                {unresolvedVisibleCount === 1
                  ? "Le nom d’une mission liée n’a pas pu être lu."
                  : `Le nom de ${String(unresolvedVisibleCount)} missions liées n’a pas pu être lu.`}
              </p>
              <Button
                className="control-button"
                onPress={() => {
                  setFailedPeers(new Set());
                }}
              >
                Relancer la lecture des noms
              </Button>
            </div>
          ) : null}
          {!loading && !failed && rows.length === 0 ? (
            <p>Aucune dépendance enregistrée pour cette mission.</p>
          ) : null}
          {rows.length ? (
            <ul className="mission-dependency-list">
              {rows.map((row) => (
                <li className="mission-dependency-row" key={row.id}>
                  <span>{title(row.source)}</span>
                  <Button
                    className="control-button mission-dependency-link"
                    aria-label={`Dépendance de ${title(row.source)} à ${title(row.destination)}`}
                    aria-pressed={selectedId === row.id}
                    onPress={() => {
                      const nextId = selectedId === row.id ? "" : row.id;
                      setSelectedId(nextId);
                      pushDependencyHistoryParam(nextId || null);
                    }}
                  >
                    <svg width="26" height="16" viewBox="0 0 26 16" aria-hidden="true">
                      <path
                        d="M1 8h23m-6-6 6 6-6 6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </Button>
                  <span>{title(row.destination)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {directDepRequest && !selected && directDepRead.state === "loading" ? (
            <p role="status" className="space-muted" data-testid="dependency-direct-loading">
              Chargement du détail de la dépendance demandée…
            </p>
          ) : null}
          {directDepRequest &&
          !selected &&
          (directDepRead.state === "error" || directDepRead.state === "ready") ? (
            <div
              className="space-warning-box space-actions"
              role="status"
              data-testid="dependency-direct-missing"
            >
              <span>
                La dépendance demandée (<code className="mono">{selectedId}</code>) est introuvable
                dans cette mission.
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSelectedId("");
                  pushDependencyHistoryParam(null);
                }}
              >
                Fermer
              </Button>
            </div>
          ) : null}
          {selected ? (
            <section className="space-subcard space-stack" aria-label="Détail de la dépendance">
              <h4>
                {title(selected.source)} → {title(selected.destination)}
              </h4>
              <p>État · {formatEnumLabel(selected.state)}</p>
              {otherMissionId && otherMissionId !== mission.id ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    onSelectMission(otherMissionId);
                  }}
                >
                  Voir {otherTitle ?? "la mission liée"}
                </Button>
              ) : null}
              <details className="space-muted">
                <summary>Détails techniques de la dépendance</summary>
                <dl className="space-kv-list">
                  <div>
                    <dt>Identifiant</dt>
                    <dd className="mono">{selected.id}</dd>
                  </div>
                  <div>
                    <dt>Productrice</dt>
                    <dd className="mono">{selected.source}</dd>
                  </div>
                  <div>
                    <dt>Consommatrice</dt>
                    <dd className="mono">{selected.destination}</dd>
                  </div>
                  {selected.resource ? (
                    <div>
                      <dt>Ressource attendue</dt>
                      <dd className="mono">{selected.resource}</dd>
                    </div>
                  ) : null}
                  {selected.evidence ? (
                    <div>
                      <dt>Preuve enregistrée</dt>
                      <dd className="mono">{selected.evidence}</dd>
                    </div>
                  ) : null}
                </dl>
              </details>
            </section>
          ) : null}
          {page > 0 || fromData?.nextCursor || toData?.nextCursor ? (
            <div className="space-actions">
              {page > 0 ? (
                <>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedId("");
                      setCursorHistory([{ from: null, to: null }]);
                    }}
                  >
                    Première page
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedId("");
                      setCursorHistory((previous) =>
                        previous.length > 1 ? previous.slice(0, -1) : previous,
                      );
                    }}
                  >
                    Page précédente
                  </Button>
                </>
              ) : null}
              <Button
                className="control-button"
                isDisabled={loading || failed || !(fromData?.nextCursor || toData?.nextCursor)}
                onPress={() => {
                  setSelectedId("");
                  setCursorHistory((previous) => [
                    ...previous,
                    {
                      from: fromData?.nextCursor ?? null,
                      to: toData?.nextCursor ?? null,
                    },
                  ]);
                }}
              >
                Dépendances suivantes
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </details>
  );
}
